import { createContext, runInContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canRecordScreen,
  type ScreenRecordingOptions,
  type ScreenRecordingSession,
  type ScreenRecordingStart,
  screenRecordingAllowedMs,
  screenRecordingHeadroomBytes,
  startScreenRecording,
} from './bug-report-recorder.ts';
import { BUG_REPORT_RECORDING_MIME_PREFERENCE } from './logger-types.ts';
import type { RecordingInputLog } from './recording-input-log.ts';
import type { RecordingPerformance, RecordingPerformanceHandle } from './recording-performance.ts';

class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  onended: (() => void) | null = null;
  stops = 0;
  displaySurface: string | undefined = 'browser';
  constructor(readonly kind: 'video' | 'audio') {}
  getSettings() {
    return this.displaySurface === undefined ? {} : { displaySurface: this.displaySurface };
  }
  stop() {
    this.stops += 1;
    this.readyState = 'ended';
  }
  endFromBrowser() {
    this.readyState = 'ended';
    this.onended?.();
  }
}

class FakeStream {
  readonly tracks: FakeTrack[];
  constructor(kinds: ('video' | 'audio')[] = ['video']) {
    this.tracks = kinds.map((kind) => new FakeTrack(kind));
  }
  getTracks() {
    return this.tracks;
  }
  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === 'video');
  }
}

interface RecorderBehaviour {
  supported: Set<string>;
  finalChunkBytes: number;
  stopEmitsEvent: boolean;
  throwOnConstruct: boolean;
  throwOnStart: boolean;
}

function fakeRecorderClass(behaviour: RecorderBehaviour) {
  const created: FakeRecorderInstance[] = [];
  class FakeRecorder {
    static isTypeSupported(type: string) {
      return behaviour.supported.has(type);
    }
    state: 'inactive' | 'recording' = 'inactive';
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    timeslice: number | undefined;
    constructor(
      readonly stream: FakeStream,
      readonly options: { mimeType: string; videoBitsPerSecond: number },
    ) {
      if (behaviour.throwOnConstruct) throw new Error('NotSupportedError');
      created.push(this);
    }
    start(timeslice: number) {
      if (behaviour.throwOnStart) throw new Error('InvalidStateError');
      this.state = 'recording';
      this.timeslice = timeslice;
    }
    emit(bytes: number) {
      this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)]) });
    }
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      if (!behaviour.stopEmitsEvent) return;
      queueMicrotask(() => {
        if (behaviour.finalChunkBytes > 0) this.emit(behaviour.finalChunkBytes);
        this.onstop?.();
      });
    }
    autoStop() {
      this.state = 'inactive';
      this.onstop?.();
    }
  }
  type FakeRecorderInstance = InstanceType<typeof FakeRecorder>;
  return { FakeRecorder, created };
}

const HEADROOM = (80_000 / 8) * 2;

const OPTIONS: ScreenRecordingOptions = {
  maxMs: 60_000,
  maxBytes: 1_000_000,
  mimeTypes: BUG_REPORT_RECORDING_MIME_PREFERENCE,
  videoBitsPerSecond: 80_000,
  headroomBytes: HEADROOM,
  timesliceMs: 1000,
  frameRate: { ideal: 15, max: 30 },
  width: { ideal: 1280, max: 1920 },
  progressIntervalMs: 250,
  finalizeTimeoutMs: 2000,
};

let behaviour: RecorderBehaviour;
let recorders: ReturnType<typeof fakeRecorderClass>;
let stream: FakeStream;
let getDisplayMedia: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  behaviour = {
    supported: new Set(['video/webm;codecs=vp8', 'video/webm', 'video/mp4']),
    finalChunkBytes: 100,
    stopEmitsEvent: true,
    throwOnConstruct: false,
    throwOnStart: false,
  };
  recorders = fakeRecorderClass(behaviour);
  stream = new FakeStream();
  getDisplayMedia = vi.fn(async () => stream);
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } });
  vi.stubGlobal('MediaRecorder', recorders.FakeRecorder);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function expectAllTracksStopped() {
  expect(stream.tracks.length).toBeGreaterThan(0);
  for (const track of stream.tracks) expect(track.stops).toBeGreaterThan(0);
}

function inputLog() {
  const startedAt: number[] = [];
  const state = { stopped: 0 };
  const logged = (start: number): RecordingInputLog => ({
    format: 'ok-recording-input/1',
    startedAt: start,
    omittedEntries: 0,
    entries: [{ at: 1200, kind: 'key', key: 'Enter' }],
  });
  return {
    startedAt,
    logged,
    get stopped() {
      return state.stopped;
    },
    start(start: number) {
      startedAt.push(start);
      return {
        stop() {
          state.stopped += 1;
          return logged(start);
        },
      };
    },
  };
}

function performanceCapture(stop: (start: number) => Promise<RecordingPerformance>) {
  const startedAt: number[] = [];
  const state = { stopped: 0 };
  return {
    startedAt,
    get stopped() {
      return state.stopped;
    },
    start(start: number): RecordingPerformanceHandle {
      startedAt.push(start);
      return {
        stop() {
          state.stopped += 1;
          return stop(start);
        },
      };
    },
  };
}

function timed(start: number): RecordingPerformance {
  return {
    format: 'ok-recording-performance/1',
    startedAt: start,
    animationFrames: { runs: [{ at: 16, intervals: [16.7, 50.1] }], omitted: 0 },
    longAnimationFrames: { measured: true, entries: [], omitted: 0 },
    profiler: 'blocked',
    profile: null,
  };
}

async function startRecording(options: Partial<ScreenRecordingOptions> = {}) {
  const started = await startScreenRecording({ ...OPTIONS, ...options });
  if (started.status !== 'recording') throw new Error(`did not start: ${started.status}`);
  const recorder = recorders.created.at(-1);
  if (recorder === undefined) throw new Error('no recorder was created');
  return { session: started.session, recorder };
}

describe('startScreenRecording', () => {
  it('records the first supported type, video only, and stores the base content type', async () => {
    const { session, recorder } = await startRecording();

    expect(recorder.options).toEqual({
      mimeType: 'video/webm;codecs=vp8',
      videoBitsPerSecond: 80_000,
    });
    expect(recorder.timeslice).toBe(1000);
    expect(session.contentType).toBe('video/webm');
    expect(getDisplayMedia).toHaveBeenCalledWith({
      video: {
        frameRate: { ideal: 15, max: 30 },
        width: { ideal: 1280, max: 1920 },
        displaySurface: 'browser',
      },
      audio: false,
      preferCurrentTab: true,
      monitorTypeSurfaces: 'exclude',
      selfBrowserSurface: 'include',
      surfaceSwitching: 'exclude',
      systemAudio: 'exclude',
    });
  });

  it('refuses an entire-screen share and stops every track before recording', async () => {
    stream = new FakeStream(['video', 'audio']);
    const [video] = stream.getVideoTracks();
    if (video === undefined) throw new Error('no video track');
    video.displaySurface = 'monitor';
    const started = await startScreenRecording(OPTIONS);
    expect(started).toEqual({ status: 'failed', reason: 'monitor-surface' });
    expectAllTracksStopped();
    expect(recorders.created).toHaveLength(0);
  });

  it.each([
    ['a window', 'window'],
    ['a tab', 'browser'],
    ['an engine that does not report the surface', undefined],
  ])('records %s', async (_label, surface) => {
    const [video] = stream.getVideoTracks();
    if (video === undefined) throw new Error('no video track');
    video.displaySurface = surface;
    const { session } = await startRecording();
    expect(session.contentType).toBe('video/webm');
  });

  it('creates and starts the recorder only after beforeStart settles on the granted stream', async () => {
    let release: (() => void) | undefined;
    const beforeStart = vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      return promise;
    });
    const pending = startScreenRecording({ ...OPTIONS, beforeStart });
    await vi.advanceTimersByTimeAsync(0);
    expect(getDisplayMedia).toHaveBeenCalledOnce();
    expect(beforeStart).toHaveBeenCalledOnce();
    expect(recorders.created).toHaveLength(0);

    release?.();
    const started = await pending;
    expect(started.status).toBe('recording');
    expect(recorders.created).toHaveLength(1);
    expect(recorders.created[0]?.state).toBe('recording');
  });

  it('stops every track and records nothing when beforeStart fails', async () => {
    const started = await startScreenRecording({
      ...OPTIONS,
      beforeStart: async () => {
        throw new Error('dialog never closed');
      },
    });
    expect(started).toEqual({ status: 'failed', reason: 'start-aborted' });
    expectAllTracksStopped();
    expect(recorders.created).toHaveLength(0);
  });

  it('does not run beforeStart for a refused entire-screen share', async () => {
    const [video] = stream.getVideoTracks();
    if (video === undefined) throw new Error('no video track');
    video.displaySurface = 'monitor';
    const beforeStart = vi.fn(async () => {});
    await startScreenRecording({ ...OPTIONS, beforeStart });
    expect(beforeStart).not.toHaveBeenCalled();
  });

  it('reports unsupported when the only supported type is neither WebM nor MP4', async () => {
    behaviour.supported = new Set(['video/x-matroska;codecs=avc1']);
    expect(
      await startScreenRecording({ ...OPTIONS, mimeTypes: ['video/x-matroska;codecs=avc1'] }),
    ).toEqual({ status: 'unsupported' });
    expect(getDisplayMedia).not.toHaveBeenCalled();
  });

  it('falls back to mp4 when no webm type is supported', async () => {
    behaviour.supported = new Set(['video/mp4']);
    const { session } = await startRecording();
    expect(session.contentType).toBe('video/mp4');
  });

  it('keeps what was recorded and releases every track on stop', async () => {
    stream = new FakeStream(['video', 'audio']);
    const { session, recorder } = await startRecording();
    recorder.emit(300);
    await vi.advanceTimersByTimeAsync(4000);
    session.stop();
    expectAllTracksStopped();

    const outcome = await session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(outcome.recording.endReason).toBe('stopped');
    expect(outcome.recording.contentType).toBe('video/webm');
    expect(outcome.recording.blob.type).toBe('video/webm');
    expect(outcome.recording.blob.size).toBe(400);
    expect(outcome.recording.durationMs).toBe(4000);
  });

  it('stops at the time cap', async () => {
    const { session, recorder } = await startRecording({ maxMs: 5000 });
    recorder.emit(200);
    await vi.advanceTimersByTimeAsync(5000);
    expectAllTracksStopped();

    const outcome = await session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(outcome.recording.endReason).toBe('time-limit');
    expect(outcome.recording.durationMs).toBe(5000);
  });

  it('stops the headroom it is given short of the size cap and never returns more than the cap', async () => {
    behaviour.finalChunkBytes = 0;
    const { session, recorder } = await startRecording({
      maxBytes: 100_000,
      headroomBytes: 30_000,
    });
    recorder.emit(50_000);
    recorder.emit(19_999);
    expect(recorder.state).toBe('recording');
    recorder.emit(1);
    expect(recorder.state).toBe('inactive');
    expectAllTracksStopped();

    const outcome = await session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(outcome.recording.endReason).toBe('size-limit');
    expect(outcome.recording.blob.size).toBeLessThanOrEqual(100_000);
  });

  it('drops trailing chunks that would push the recording over the cap', async () => {
    behaviour.finalChunkBytes = 60_000;
    const { session, recorder } = await startRecording({ maxBytes: 100_000 });
    recorder.emit(50_000);
    session.stop();

    const outcome = await session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(outcome.recording.endReason).toBe('size-limit');
    expect(outcome.recording.blob.size).toBe(50_000);
  });

  it('ends when the reporter stops sharing from the browser', async () => {
    const { session, recorder } = await startRecording();
    recorder.emit(100);
    stream.getVideoTracks()[0]?.endFromBrowser();
    expectAllTracksStopped();

    const outcome = await session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(outcome.recording.endReason).toBe('share-ended');
  });

  it('reports share-ended when the recorder stops on its own', async () => {
    const { session, recorder } = await startRecording();
    recorder.emit(100);
    recorder.autoStop();
    expectAllTracksStopped();

    const outcome = await session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(outcome.recording.endReason).toBe('share-ended');
  });

  it('starts the input log as recording starts, and keeps what it logged with the recording and its start time', async () => {
    vi.setSystemTime(Date.UTC(2026, 10, 21, 9, 0, 0));
    const input = inputLog();
    const { session, recorder } = await startRecording({ logInput: input.start });
    expect(input.startedAt).toEqual([Date.now()]);
    recorder.emit(100);
    await vi.advanceTimersByTimeAsync(3000);
    expect(input.stopped).toBe(0);
    session.stop();

    const outcome = await session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(input.stopped).toBe(1);
    expect(outcome.recording.startedAt).toBe(input.startedAt[0]);
    expect(outcome.recording.durationMs).toBe(3000);
    expect(outcome.recording.input).toEqual(input.logged(input.startedAt[0] ?? 0));
  });

  it.each([
    ['the reporter cancels', (session: ScreenRecordingSession) => session.cancel()],
    [
      'the recorder stops on its own',
      (_session: ScreenRecordingSession, recorder: { autoStop(): void }) => recorder.autoStop(),
    ],
    ['the browser ends the share', () => stream.getVideoTracks()[0]?.endFromBrowser()],
  ])('stops the input log when %s', async (_label, end) => {
    const input = inputLog();
    const { session, recorder } = await startRecording({ logInput: input.start });
    recorder.emit(100);
    end(session, recorder);

    const outcome = await session.done;
    expect(input.stopped).toBe(1);
    if (outcome.status === 'finished')
      expect(outcome.recording.input).toEqual(input.logged(input.startedAt[0] ?? 0));
  });

  it('times the page from the recording start, and keeps the timing with the recording', async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 4, 9, 0, 0));
    const capture = performanceCapture(async (start) => timed(start));
    const { session, recorder } = await startRecording({ capturePerformance: capture.start });
    expect(capture.startedAt).toEqual([Date.now()]);
    recorder.emit(100);
    session.stop();

    const outcome = await session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(capture.stopped).toBe(1);
    expect(outcome.recording.performance).toEqual(timed(capture.startedAt[0] ?? 0));
  });

  it.each([
    ['the reporter cancels', (session: ScreenRecordingSession) => session.cancel()],
    [
      'the recorder stops on its own',
      (_session: ScreenRecordingSession, recorder: { autoStop(): void }) => recorder.autoStop(),
    ],
    ['the browser ends the share', () => stream.getVideoTracks()[0]?.endFromBrowser()],
  ])('stops timing the page when %s', async (_label, end) => {
    const capture = performanceCapture(async (start) => timed(start));
    const { session, recorder } = await startRecording({ capturePerformance: capture.start });
    recorder.emit(100);
    end(session, recorder);

    await session.done;
    expect(capture.stopped).toBe(1);
  });

  it('discards a take cancelled while its timing is still stopping', async () => {
    const stopping = Promise.withResolvers<RecordingPerformance>();
    const capture = performanceCapture(() => stopping.promise);
    const { session, recorder } = await startRecording({ capturePerformance: capture.start });
    recorder.emit(100);
    session.stop();
    await vi.advanceTimersByTimeAsync(0);

    session.cancel();
    stopping.resolve(timed(capture.startedAt[0] ?? 0));

    expect(await session.done).toEqual({ status: 'cancelled' });
  });

  it('finishes the recording without timing when the timing never stops', async () => {
    const capture = performanceCapture(() => new Promise(() => {}));
    const { session, recorder } = await startRecording({ capturePerformance: capture.start });
    recorder.emit(100);
    session.stop();

    const done = session.done;
    await vi.advanceTimersByTimeAsync(OPTIONS.finalizeTimeoutMs);
    const outcome = await done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(outcome.recording.blob.size).toBeGreaterThan(0);
    expect(outcome.recording.performance).toBeNull();
  });

  it.each([
    ['fails to stop', performanceCapture(() => Promise.reject(new Error('profiler gone'))).start],
    [
      'fails to start',
      () => {
        throw new Error('no observer');
      },
    ],
  ])('records without timing when the timing %s', async (_label, capturePerformance) => {
    const { session, recorder } = await startRecording({ capturePerformance });
    recorder.emit(100);
    session.stop();

    const outcome = await session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(outcome.recording.performance).toBeNull();
  });

  it('carries its start time and no input log when none was asked for', async () => {
    vi.setSystemTime(Date.UTC(2026, 10, 21, 9, 0, 0));
    const startedAt = Date.now();
    const { session, recorder } = await startRecording();
    recorder.emit(100);
    session.stop();

    const outcome = await session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(outcome.recording.startedAt).toBe(startedAt);
    expect(outcome.recording.input).toBeNull();
    expect(outcome.recording.performance).toBeNull();
  });

  it('discards everything and releases every track on cancel', async () => {
    const { session, recorder } = await startRecording();
    recorder.emit(500);
    session.cancel();
    expectAllTracksStopped();
    expect(recorder.state).toBe('inactive');
    expect(await session.done).toEqual({ status: 'cancelled' });
  });

  it('fails and releases every track when the recorder errors', async () => {
    const { session, recorder } = await startRecording();
    recorder.onerror?.();
    expectAllTracksStopped();
    expect(await session.done).toEqual({ status: 'failed', reason: 'recorder-error' });
  });

  it('fails as empty when nothing was recorded', async () => {
    behaviour.finalChunkBytes = 0;
    const { session } = await startRecording();
    session.stop();
    expect(await session.done).toEqual({ status: 'failed', reason: 'empty' });
  });

  it('settles from the recorded chunks when the recorder never fires stop', async () => {
    behaviour.stopEmitsEvent = false;
    const { session, recorder } = await startRecording();
    recorder.emit(100);
    session.stop();
    expectAllTracksStopped();
    await vi.advanceTimersByTimeAsync(2000);

    const outcome = await session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(outcome.recording.blob.size).toBe(100);
  });

  it('reports elapsed time and bytes while recording', async () => {
    const onProgress = vi.fn();
    const { session, recorder } = await startRecording({ onProgress });
    await vi.advanceTimersByTimeAsync(500);
    recorder.emit(42);
    expect(onProgress).toHaveBeenLastCalledWith({ elapsedMs: 500, bytes: 42 });
    session.cancel();
    onProgress.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('releases the tracks when the recorder cannot be created or started', async () => {
    behaviour.throwOnConstruct = true;
    expect(await startScreenRecording(OPTIONS)).toEqual({
      status: 'failed',
      reason: 'recorder-unavailable',
    });
    expectAllTracksStopped();

    behaviour.throwOnConstruct = false;
    behaviour.throwOnStart = true;
    stream = new FakeStream();
    expect(await startScreenRecording(OPTIONS)).toEqual({
      status: 'failed',
      reason: 'recorder-start-failed',
    });
    expectAllTracksStopped();
  });

  it.each([
    [{ name: 'NotAllowedError', message: 'Permission denied' }, { status: 'cancelled' }],
    [{ name: 'AbortError', message: '' }, { status: 'cancelled' }],
    [
      { name: 'NotAllowedError', message: 'Permission denied by system' },
      { status: 'failed', reason: 'system-denied' },
    ],
    [
      { name: 'NotReadableError', message: '' },
      { status: 'failed', reason: 'NotReadableError' },
    ],
  ] as const)('maps a refused capture %o to %o', async (error, expected) => {
    getDisplayMedia.mockRejectedValueOnce(error);
    expect(await startScreenRecording(OPTIONS)).toEqual(expected);
    expect(recorders.created).toHaveLength(0);
  });

  it('reports unsupported without asking for capture when recording is unavailable', async () => {
    behaviour.supported = new Set();
    expect(await startScreenRecording(OPTIONS)).toEqual({ status: 'unsupported' });
    vi.stubGlobal('MediaRecorder', undefined);
    expect(canRecordScreen()).toBe(false);
    expect(await startScreenRecording(OPTIONS)).toEqual({ status: 'unsupported' });
    vi.stubGlobal('MediaRecorder', recorders.FakeRecorder);
    vi.stubGlobal('navigator', { mediaDevices: {} });
    expect(canRecordScreen()).toBe(false);
    expect(await startScreenRecording(OPTIONS)).toEqual({ status: 'unsupported' });
    expect(getDisplayMedia).not.toHaveBeenCalled();
  });

  it('detects support when display capture and MediaRecorder exist', () => {
    expect(canRecordScreen()).toBe(true);
  });
});

describe('startScreenRecording as embedded source', () => {
  it('records from its serialized form with nothing but browser globals in scope', async () => {
    vi.useRealTimers();
    const source = startScreenRecording.toString();
    expect(source).not.toContain('__name(');
    behaviour.finalChunkBytes = 64;
    const context = createContext({
      navigator: { mediaDevices: { getDisplayMedia } },
      MediaRecorder: recorders.FakeRecorder,
      Blob,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      options: { ...OPTIONS, maxMs: 30 },
    });
    const started = (await runInContext(`(${source})(options)`, context)) as ScreenRecordingStart;
    if (started.status !== 'recording') throw new Error(started.status);
    const outcome = await started.session.done;
    if (outcome.status !== 'finished') throw new Error(outcome.status);
    expect(outcome.recording.endReason).toBe('time-limit');
    expect(outcome.recording.blob.size).toBe(64);
    expectAllTracksStopped();
  });
});

describe('screen recording budget', () => {
  it('keeps two timeslices of the bitrate as headroom', () => {
    expect(screenRecordingHeadroomBytes(600_000, 1000)).toBe(150_000);
    expect(screenRecordingHeadroomBytes(80_000, 1000)).toBe(HEADROOM);
    expect(screenRecordingHeadroomBytes(1_000_001, 1000)).toBe(250_001);
  });

  it('allows the time the budget holds after the headroom, never more than the cap or less than zero', () => {
    const options = { maxMs: 60_000, videoBitsPerSecond: 600_000, headroomBytes: 150_000 };
    expect(screenRecordingAllowedMs(150_000 + 75_000 * 30, options)).toBe(30_000);
    expect(screenRecordingAllowedMs(20_000_000, options)).toBe(60_000);
    expect(screenRecordingAllowedMs(100_000, options)).toBe(0);
  });

  it('computes the same time from its serialized form', () => {
    const source = screenRecordingAllowedMs.toString();
    expect(source).not.toContain('__name(');
    const options = { maxMs: 60_000, videoBitsPerSecond: 600_000, headroomBytes: 150_000 };
    const embedded = runInContext(
      `(${source})`,
      createContext({}),
    ) as typeof screenRecordingAllowedMs;
    expect(embedded(1_234_567, options)).toBe(screenRecordingAllowedMs(1_234_567, options));
  });
});
