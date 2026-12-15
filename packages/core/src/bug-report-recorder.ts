import type { OkBugReportRecordingContentType } from './logger-types.ts';
import type { RecordingInputLog, RecordingInputLogHandle } from './recording-input-log.ts';
import type { RecordingPerformance, RecordingPerformanceHandle } from './recording-performance.ts';

export type ScreenRecordingEndReason =
  | 'stopped'
  | 'time-limit'
  | 'size-limit'
  | 'share-ended'
  | 'incomplete';

export interface ScreenRecording {
  readonly blob: Blob;
  readonly contentType: OkBugReportRecordingContentType;
  readonly startedAt: number | null;
  readonly durationMs: number;
  readonly endReason: ScreenRecordingEndReason;
  readonly input: RecordingInputLog | null;
  readonly performance: RecordingPerformance | null;
}

export type ScreenRecordingOutcome =
  | { readonly status: 'finished'; readonly recording: ScreenRecording }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly reason: string };

export interface ScreenRecordingProgress {
  readonly elapsedMs: number;
  readonly bytes: number;
}

export interface ScreenRecordingSession {
  readonly contentType: OkBugReportRecordingContentType;
  readonly done: Promise<ScreenRecordingOutcome>;
  stop(): void;
  cancel(): void;
}

export type ScreenRecordingStart =
  | { readonly status: 'recording'; readonly session: ScreenRecordingSession }
  | { readonly status: 'cancelled' }
  | { readonly status: 'unsupported' }
  | { readonly status: 'failed'; readonly reason: string };

export interface ScreenRecordingOptions {
  readonly maxMs: number;
  readonly maxBytes: number;
  readonly mimeTypes: readonly string[];
  readonly videoBitsPerSecond: number;
  readonly headroomBytes: number;
  readonly timesliceMs: number;
  readonly frameRate: { readonly ideal: number; readonly max: number };
  readonly width: { readonly ideal: number; readonly max: number };
  readonly progressIntervalMs: number;
  readonly finalizeTimeoutMs: number;
  readonly onProgress?: (progress: ScreenRecordingProgress) => void;
  readonly beforeStart?: () => Promise<void>;
  readonly logInput?: (startedAt: number) => RecordingInputLogHandle;
  readonly capturePerformance?: (startedAt: number) => RecordingPerformanceHandle;
}

export const SCREEN_RECORDING_CAPTURE = {
  timesliceMs: 1000,
  frameRate: { ideal: 15, max: 30 },
  width: { ideal: 1280, max: 1920 },
  progressIntervalMs: 250,
  finalizeTimeoutMs: 2000,
} as const satisfies Partial<ScreenRecordingOptions>;

export const DESKTOP_SCREEN_RECORDING_BITS_PER_SECOND = 1_500_000;
export const CLOUD_SCREEN_RECORDING_BITS_PER_SECOND = 600_000;

export function screenRecordingHeadroomBytes(
  videoBitsPerSecond: number,
  timesliceMs: number,
): number {
  return Math.ceil((videoBitsPerSecond / 8) * (timesliceMs / 1000) * 2);
}

/**
 * STOP: the cloud diagnostics client embeds this with `Function.prototype.toString()`, so it may
 * reference nothing outside its own body.
 */
export function screenRecordingAllowedMs(
  budgetBytes: number,
  options: Pick<ScreenRecordingOptions, 'maxMs' | 'videoBitsPerSecond' | 'headroomBytes'>,
): number {
  const bytesPerSecond = options.videoBitsPerSecond / 8;
  return Math.max(
    0,
    Math.min(
      options.maxMs,
      Math.floor(((budgetBytes - options.headroomBytes) / bytesPerSecond) * 1000),
    ),
  );
}

export function canRecordScreen(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function' &&
    typeof MediaRecorder !== 'undefined' &&
    typeof MediaRecorder.isTypeSupported === 'function'
  );
}

/**
 * STOP: this runs through `Function.prototype.toString()` in the injected cloud diagnostics
 * client, so it may reference nothing outside its own body, and every inner helper must be an
 * object-literal method. esbuild's `--keep-names` rewrites a named inner function to
 * `__name(fn, 'fn')`, which serializes into the page as an undefined reference.
 */
export async function startScreenRecording(
  options: ScreenRecordingOptions,
): Promise<ScreenRecordingStart> {
  const media = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
  if (
    typeof media?.getDisplayMedia !== 'function' ||
    typeof MediaRecorder === 'undefined' ||
    typeof MediaRecorder.isTypeSupported !== 'function'
  )
    return { status: 'unsupported' };
  const mimeType = options.mimeTypes.find((type) => MediaRecorder.isTypeSupported(type));
  if (mimeType === undefined) return { status: 'unsupported' };
  const baseType = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  const contentType: OkBugReportRecordingContentType | null =
    baseType === 'video/webm' || baseType === 'video/mp4' ? baseType : null;
  if (contentType === null) return { status: 'unsupported' };
  const request: DisplayMediaStreamOptions & {
    preferCurrentTab: boolean;
    monitorTypeSurfaces: string;
    selfBrowserSurface: string;
    surfaceSwitching: string;
    systemAudio: string;
  } = {
    video: { frameRate: options.frameRate, width: options.width, displaySurface: 'browser' },
    audio: false,
    preferCurrentTab: true,
    monitorTypeSurfaces: 'exclude',
    selfBrowserSurface: 'include',
    surfaceSwitching: 'exclude',
    systemAudio: 'exclude',
  };
  let stream: MediaStream;
  try {
    stream = await media.getDisplayMedia(request);
  } catch (error) {
    const name = String((error as { name?: unknown } | null)?.name ?? '');
    const message = String((error as { message?: unknown } | null)?.message ?? '');
    if (name === 'NotAllowedError' && /system/i.test(message))
      return { status: 'failed', reason: 'system-denied' };
    if (name === 'NotAllowedError' || name === 'AbortError') return { status: 'cancelled' };
    return { status: 'failed', reason: name || 'capture-failed' };
  }
  const surface = stream.getVideoTracks()[0]?.getSettings?.().displaySurface;
  if (surface === 'monitor') {
    for (const track of stream.getTracks()) track.stop();
    return { status: 'failed', reason: 'monitor-surface' };
  }
  if (options.beforeStart !== undefined) {
    try {
      await options.beforeStart();
    } catch {
      for (const track of stream.getTracks()) track.stop();
      return { status: 'failed', reason: 'start-aborted' };
    }
  }
  const chunks: Blob[] = [];
  let bytes = 0;
  let endReason: ScreenRecordingEndReason | null = null;
  let cancelled = false;
  let failure: string | null = null;
  let settled = false;
  let startedAt = Date.now();
  let endedAt = startedAt;
  let timeLimit: ReturnType<typeof setTimeout> | undefined;
  let progress: ReturnType<typeof setInterval> | undefined;
  let finalizeTimer: ReturnType<typeof setTimeout> | undefined;
  let recorder: MediaRecorder | null = null;
  let inputLog: RecordingInputLogHandle | null = null;
  let input: RecordingInputLog | null = null;
  let performanceCapture: RecordingPerformanceHandle | null = null;
  let performanceResult: Promise<RecordingPerformance | null> | null = null;
  const { promise: done, resolve: resolveDone } = Promise.withResolvers<ScreenRecordingOutcome>();

  const session = {
    releaseTracks() {
      clearTimeout(timeLimit);
      clearInterval(progress);
      for (const track of stream.getTracks()) {
        track.onended = null;
        track.stop();
      }
    },
    stopInput() {
      if (inputLog === null) return;
      input = inputLog.stop();
      inputLog = null;
    },
    stopPerformance() {
      const capture = performanceCapture;
      performanceCapture = null;
      performanceResult ??=
        capture &&
        Promise.race([
          capture.stop().catch(() => null),
          new Promise<null>((resolve) => setTimeout(resolve, options.finalizeTimeoutMs, null)),
        ]);
    },
    report() {
      options.onProgress?.({ elapsedMs: Math.max(0, Date.now() - startedAt), bytes });
    },
    end(reason: ScreenRecordingEndReason) {
      if (endReason !== null) return;
      endReason = reason;
      endedAt = Date.now();
      session.stopInput();
      session.stopPerformance();
      if (recorder !== null && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          failure ??= 'stop-failed';
        }
      }
      session.releaseTracks();
      finalizeTimer = setTimeout(() => session.finalize(), options.finalizeTimeoutMs);
    },
    fail(reason: string) {
      failure ??= reason;
      session.end('stopped');
      session.finalize();
    },
    finalize() {
      if (settled) return;
      settled = true;
      clearTimeout(finalizeTimer);
      session.stopInput();
      session.stopPerformance();
      session.releaseTracks();
      if (cancelled) {
        resolveDone({ status: 'cancelled' });
        return;
      }
      if (failure !== null) {
        resolveDone({ status: 'failed', reason: failure });
        return;
      }
      let total = chunks.reduce((sum, chunk) => sum + chunk.size, 0);
      let reason = endReason ?? 'share-ended';
      while (total > options.maxBytes && chunks.length > 1) {
        total -= chunks.pop()?.size ?? 0;
        reason = 'size-limit';
      }
      if (total === 0 || total > options.maxBytes) {
        resolveDone({ status: 'failed', reason: total === 0 ? 'empty' : 'too-large' });
        return;
      }
      const recording = {
        blob: new Blob(chunks, { type: contentType }),
        contentType,
        startedAt,
        durationMs: Math.max(0, endedAt - startedAt),
        endReason: reason,
        input,
      };
      void (performanceResult ?? Promise.resolve(null)).then((performance) =>
        resolveDone(
          cancelled
            ? { status: 'cancelled' }
            : { status: 'finished', recording: { ...recording, performance } },
        ),
      );
    },
  };

  try {
    recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: options.videoBitsPerSecond,
    });
  } catch {
    session.releaseTracks();
    return { status: 'failed', reason: 'recorder-unavailable' };
  }
  const active = recorder;
  active.ondataavailable = (event) => {
    if (!event.data || event.data.size === 0 || settled) return;
    chunks.push(event.data);
    bytes += event.data.size;
    session.report();
    if (bytes + options.headroomBytes >= options.maxBytes) session.end('size-limit');
  };
  active.onstop = () => {
    if (endReason === null) {
      endReason = 'share-ended';
      endedAt = Date.now();
    }
    session.finalize();
  };
  active.onerror = () => session.fail('recorder-error');
  for (const track of stream.getVideoTracks()) track.onended = () => session.end('share-ended');
  try {
    active.start(options.timesliceMs);
  } catch {
    session.releaseTracks();
    return { status: 'failed', reason: 'recorder-start-failed' };
  }
  startedAt = Date.now();
  endedAt = startedAt;
  inputLog = options.logInput?.(startedAt) ?? null;
  try {
    performanceCapture = options.capturePerformance?.(startedAt) ?? null;
  } catch {
    performanceCapture = null;
  }
  timeLimit = setTimeout(() => session.end('time-limit'), options.maxMs);
  progress = setInterval(() => session.report(), options.progressIntervalMs);
  if (stream.getVideoTracks().every((track) => track.readyState === 'ended'))
    session.end('share-ended');

  return {
    status: 'recording',
    session: {
      contentType,
      done,
      stop() {
        session.end('stopped');
      },
      cancel() {
        cancelled = true;
        session.end('stopped');
        session.finalize();
      },
    },
  };
}
