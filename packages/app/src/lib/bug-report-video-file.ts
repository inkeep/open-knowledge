import {
  SCREEN_RECORDING_CAPTURE,
  type ScreenRecording,
  type ScreenRecordingEndReason,
} from '@inkeep/openknowledge-core/bug-report-recorder';
import {
  bugReportRecordingBaseType,
  type OkBugReportRecordingContentType,
} from '@inkeep/openknowledge-core/logger-types';

export interface VideoFileOptions {
  readonly maxMs: number;
  readonly maxBytes: number;
  readonly videoBitsPerSecond: number;
  readonly headroomBytes: number;
  readonly mimeTypes: readonly string[];
  readonly signal: AbortSignal;
  readonly onProgress?: (progress: VideoFileProgress) => void;
}

export interface VideoFileProgress {
  readonly elapsedMs: number;
  readonly totalMs: number;
}

export type VideoFileFailure =
  | 'unsupported'
  | 'unreadable'
  | 'timed-out'
  | 'playback-blocked'
  | 'stalled'
  | 'too-large'
  | 'empty'
  | 'encode-failed';

export type VideoFileOutcome =
  | { readonly status: 'finished'; readonly recording: ScreenRecording }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly reason: VideoFileFailure };

export const VIDEO_FILE_MAX_DIMENSION = 1280;

const LOAD_TIMEOUT_MS = 10_000;
const STALL_LIMIT_MS = 10_000;
const PROGRESS_INTERVAL_MS = 250;
const ENDS_EARLY_TOLERANCE_MS = 500;

export function canCompressVideo(): boolean {
  return (
    typeof MediaRecorder !== 'undefined' &&
    typeof MediaRecorder.isTypeSupported === 'function' &&
    typeof HTMLCanvasElement !== 'undefined' &&
    typeof HTMLCanvasElement.prototype.captureStream === 'function'
  );
}

type Wait = 'ok' | 'error' | 'timeout' | 'aborted';

function waitForEvent(
  target: HTMLVideoElement,
  ok: keyof HTMLMediaElementEventMap,
  signal: AbortSignal,
): Promise<Wait> {
  return new Promise((resolve) => {
    const settle = (result: Wait) => {
      clearTimeout(timer);
      target.removeEventListener(ok, onOk);
      target.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onOk = () => settle('ok');
    const onError = () => settle('error');
    const onAbort = () => settle('aborted');
    const timer = setTimeout(() => settle('timeout'), LOAD_TIMEOUT_MS);
    target.addEventListener(ok, onOk);
    target.addEventListener('error', onError);
    signal.addEventListener('abort', onAbort);
  });
}

async function durationAtEndMs(video: HTMLVideoElement, signal: AbortSignal) {
  if (Number.isFinite(video.duration)) return video.duration * 1000;
  const changed = waitForEvent(video, 'durationchange', signal);
  video.currentTime = Number.MAX_SAFE_INTEGER;
  if ((await changed) !== 'ok' || !Number.isFinite(video.duration)) return null;
  return video.duration * 1000;
}

async function knownDurationMs(video: HTMLVideoElement, signal: AbortSignal) {
  if (Number.isFinite(video.duration)) return video.duration * 1000;
  const durationMs = await durationAtEndMs(video, signal);
  if (durationMs === null) return null;
  const rewound = waitForEvent(video, 'seeked', signal);
  video.currentTime = 0;
  return (await rewound) === 'ok' ? durationMs : null;
}

async function encodedDurationMs(blob: Blob, signal: AbortSignal) {
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'metadata';
  try {
    const loaded = waitForEvent(video, 'loadedmetadata', signal);
    video.src = url;
    if ((await loaded) !== 'ok') return null;
    return await durationAtEndMs(video, signal);
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

function fitWithin(width: number, height: number) {
  const scale = Math.min(1, VIDEO_FILE_MAX_DIMENSION / Math.max(width, height));
  const even = (value: number) => Math.max(2, Math.round((value * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

function encode(
  video: HTMLVideoElement,
  sourceMs: number | null,
  options: VideoFileOptions,
): Promise<VideoFileOutcome> {
  const failed = (reason: VideoFileFailure): Promise<VideoFileOutcome> =>
    Promise.resolve({ status: 'failed', reason });
  const mimeType = options.mimeTypes.find((type) => MediaRecorder.isTypeSupported(type));
  const contentType: OkBugReportRecordingContentType | null =
    mimeType === undefined ? null : bugReportRecordingBaseType(mimeType);
  if (mimeType === undefined || contentType === null) return failed('unsupported');
  const size = fitWithin(video.videoWidth, video.videoHeight);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d');
  if (context === null) return failed('unsupported');
  const stream = canvas.captureStream(SCREEN_RECORDING_CAPTURE.frameRate.ideal);
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: options.videoBitsPerSecond,
    });
  } catch {
    for (const track of stream.getTracks()) track.stop();
    return failed('unsupported');
  }
  const totalMs = Math.min(sourceMs ?? options.maxMs, options.maxMs);
  const chunks: { readonly blob: Blob; readonly endMs: number }[] = [];
  let bytes = 0;
  let endReason: ScreenRecordingEndReason | null = null;
  let failure: VideoFileFailure | null = null;
  let drawnMs = 0;
  let suspended = false;
  let lastProgressMs = 0;
  let lastProgressAt = performance.now();
  let frame = 0;
  let watch: ReturnType<typeof setInterval> | undefined;
  let finalizeTimer: ReturnType<typeof setTimeout> | undefined;
  const { promise, resolve } = Promise.withResolvers<VideoFileOutcome>();

  const sourceMsNow = () => Math.min(video.currentTime * 1000, options.maxMs);
  const draw = () => {
    if (endReason !== null || suspended) return;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    drawnMs = sourceMsNow();
    if (video.currentTime * 1000 >= options.maxMs) end('time-limit');
    else frame = requestAnimationFrame(draw);
  };
  const play = () =>
    video.play().then(
      () => {
        if (endReason === null && !suspended) frame = requestAnimationFrame(draw);
      },
      (error: unknown) => {
        if (endReason !== null || suspended) return;
        failure ??=
          (error as { name?: unknown } | null)?.name === 'NotAllowedError'
            ? 'playback-blocked'
            : 'unreadable';
        end('stopped');
      },
    );
  const suspend = () => {
    if (suspended || endReason !== null) return;
    suspended = true;
    cancelAnimationFrame(frame);
    video.pause();
    if (recorder.state === 'recording') recorder.pause();
  };
  const resume = () => {
    if (!suspended || endReason !== null) return;
    suspended = false;
    lastProgressAt = performance.now();
    if (recorder.state === 'paused') recorder.resume();
    void play();
  };
  const onVisibility = () => (document.visibilityState === 'hidden' ? suspend() : resume());
  const tick = () => {
    options.onProgress?.({ elapsedMs: drawnMs, totalMs });
    if (suspended || endReason !== null) return;
    if (drawnMs > lastProgressMs) {
      lastProgressMs = drawnMs;
      lastProgressAt = performance.now();
    } else if (performance.now() - lastProgressAt >= STALL_LIMIT_MS) {
      failure ??= 'stalled';
      end('stopped');
    }
  };
  const release = () => {
    cancelAnimationFrame(frame);
    clearInterval(watch);
    clearTimeout(finalizeTimer);
    recorder.onstop = null;
    video.pause();
    video.onended = null;
    video.onerror = null;
    document.removeEventListener('visibilitychange', onVisibility);
    options.signal.removeEventListener('abort', onAbort);
    for (const track of stream.getTracks()) track.stop();
  };
  const finalize = () => {
    release();
    if (options.signal.aborted) {
      resolve({ status: 'cancelled' });
      return;
    }
    if (failure !== null) {
      resolve({ status: 'failed', reason: failure });
      return;
    }
    let total = bytes;
    let reason = endReason ?? 'stopped';
    let keptMs = drawnMs;
    while (total > options.maxBytes && chunks.length > 1) {
      total -= chunks.pop()?.blob.size ?? 0;
      keptMs = chunks.at(-1)?.endMs ?? 0;
      reason = 'size-limit';
    }
    if (total === 0 || total > options.maxBytes) {
      resolve({ status: 'failed', reason: total === 0 ? 'empty' : 'too-large' });
      return;
    }
    const blob = new Blob(
      chunks.map((chunk) => chunk.blob),
      { type: contentType },
    );
    const finish = (encodedMs: number | null) => {
      if (options.signal.aborted) {
        resolve({ status: 'cancelled' });
        return;
      }
      if (encodedMs === null) {
        console.warn('[bug-report] the prepared video could not be read back to measure it', {
          playedMs: Math.round(keptMs),
          endReason: reason,
        });
      }
      const endsEarly =
        encodedMs !== null &&
        reason !== 'size-limit' &&
        keptMs - encodedMs > ENDS_EARLY_TOLERANCE_MS;
      const durationMs =
        encodedMs !== null && (endsEarly || reason === 'size-limit') ? encodedMs : keptMs;
      resolve({
        status: 'finished',
        recording: {
          blob,
          contentType,
          startedAt: null,
          durationMs: Math.round(durationMs),
          endReason: endsEarly ? 'incomplete' : reason,
          input: null,
          performance: null,
        },
      });
    };
    encodedDurationMs(blob, options.signal).then(finish, () => finish(null));
  };
  const end = (reason: ScreenRecordingEndReason) => {
    if (endReason !== null) return;
    endReason = reason;
    cancelAnimationFrame(frame);
    video.pause();
    if (recorder.state === 'inactive') {
      finalize();
      return;
    }
    recorder.onstop = finalize;
    finalizeTimer = setTimeout(finalize, SCREEN_RECORDING_CAPTURE.finalizeTimeoutMs);
    try {
      recorder.stop();
    } catch {
      failure ??= 'encode-failed';
      finalize();
    }
  };
  const onAbort = () => end('stopped');

  recorder.ondataavailable = (event) => {
    if (!event.data || event.data.size === 0) return;
    chunks.push({ blob: event.data, endMs: drawnMs });
    bytes += event.data.size;
    if (endReason === null && bytes + options.headroomBytes >= options.maxBytes) end('size-limit');
  };
  recorder.onerror = () => {
    failure ??= 'encode-failed';
    end('stopped');
  };
  video.onended = () => {
    drawnMs = sourceMsNow();
    end('stopped');
  };
  video.onerror = () => {
    failure ??= 'unreadable';
    end('stopped');
  };
  options.signal.addEventListener('abort', onAbort);
  document.addEventListener('visibilitychange', onVisibility);
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  try {
    recorder.start(SCREEN_RECORDING_CAPTURE.timesliceMs);
  } catch {
    release();
    return failed('unsupported');
  }
  watch = setInterval(tick, PROGRESS_INTERVAL_MS);
  tick();
  if (document.visibilityState === 'hidden') suspend();
  else void play();
  return promise;
}

export async function prepareVideoFile(
  file: Blob,
  options: VideoFileOptions,
): Promise<VideoFileOutcome> {
  if (!canCompressVideo()) return { status: 'failed', reason: 'unsupported' };
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.setAttribute('aria-hidden', 'true');
  video.style.cssText =
    'position:fixed;inset-inline-start:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  try {
    const loaded = waitForEvent(video, 'loadedmetadata', options.signal);
    video.src = url;
    document.body.append(video);
    const load = await loaded;
    if (load === 'aborted') return { status: 'cancelled' };
    if (load === 'timeout') return { status: 'failed', reason: 'timed-out' };
    if (load === 'error' || video.videoWidth === 0 || video.videoHeight === 0)
      return { status: 'failed', reason: 'unreadable' };
    const sourceMs = await knownDurationMs(video, options.signal);
    if (options.signal.aborted) return { status: 'cancelled' };
    return await encode(video, sourceMs, options);
  } finally {
    video.removeAttribute('src');
    video.load();
    video.remove();
    URL.revokeObjectURL(url);
  }
}
