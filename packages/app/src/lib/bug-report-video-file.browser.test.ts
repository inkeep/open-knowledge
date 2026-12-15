import { describe, expect, test, vi } from 'vitest';
import phoneVideoUrl from '../../tests/fixtures/bug-report-video/phone.webm?url';
import completePhoneEncodingUrl from '../../tests/fixtures/bug-report-video/phone-encoded-complete.webm?url';
import shortPhoneEncodingUrl from '../../tests/fixtures/bug-report-video/phone-encoded-short.webm?url';
import sizeChunksUrl from '../../tests/fixtures/bug-report-video/size-chunks.webm?url';
import smallVideoUrl from '../../tests/stress/_fixtures/real-video.mp4?url';
import { prepareVideoFile, type VideoFileOptions } from './bug-report-video-file';

async function loadVideoFixture(url: string): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load video fixture: ${response.status}`);
  return response.blob();
}

function options(overrides: Partial<VideoFileOptions> = {}): VideoFileOptions {
  return {
    maxMs: 60_000,
    maxBytes: 16 * 1024 * 1024,
    videoBitsPerSecond: 300_000,
    headroomBytes: 75_000,
    mimeTypes: ['video/webm;codecs=vp8', 'video/webm'],
    signal: new AbortController().signal,
    ...overrides,
  };
}

function nextVideoEvent(video: HTMLVideoElement, event: 'loadeddata' | 'durationchange') {
  return new Promise<void>((resolve, reject) => {
    video.addEventListener(event, () => resolve(), { once: true });
    video.addEventListener('error', () => reject(new Error(`No ${event}: the video failed`)), {
      once: true,
    });
  });
}

async function readVideoMetadata(blob: Blob) {
  const video = document.createElement('video');
  const url = URL.createObjectURL(blob);
  try {
    const loaded = nextVideoEvent(video, 'loadeddata');
    video.src = url;
    await loaded;
    if (!Number.isFinite(video.duration)) {
      const measured = nextVideoEvent(video, 'durationchange');
      video.currentTime = Number.MAX_SAFE_INTEGER;
      await measured;
    }
    return {
      width: video.videoWidth,
      height: video.videoHeight,
      durationMs: Math.round(video.duration * 1000),
    };
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

function encoderEmitsOnly(encoded: Blob) {
  const nativeStart = MediaRecorder.prototype.start;
  const nativeOutput = { size: 0 };
  const start = vi.spyOn(MediaRecorder.prototype, 'start').mockImplementation(function (
    this: MediaRecorder,
    timeslice?: number,
  ) {
    const onDataAvailable = this.ondataavailable;
    let delivered = false;
    this.ondataavailable = (event) => {
      nativeOutput.size += event.data.size;
      if (delivered) return;
      delivered = true;
      onDataAvailable?.call(this, new BlobEvent('dataavailable', { data: encoded }));
    };
    nativeStart.call(this, timeslice);
  });
  return { start, nativeOutput };
}

describe('prepareVideoFile', () => {
  test('re-encodes even a video that would already fit, so only its picture is sent', async () => {
    const source = await loadVideoFixture(smallVideoUrl);
    const { width, height, durationMs } = await readVideoMetadata(source);

    const outcome = await prepareVideoFile(source, options());

    if (outcome.status !== 'finished') throw new Error(`not prepared: ${JSON.stringify(outcome)}`);
    expect(outcome.recording.blob).not.toBe(source);
    expect(outcome.recording.contentType).toBe('video/webm');
    expect(outcome.recording.endReason).toBe('stopped');
    expect(outcome.recording.durationMs).toBe(durationMs);
    expect(await readVideoMetadata(outcome.recording.blob)).toMatchObject({ width, height });
  });

  test('re-encodes a phone-shaped video too large to send into one that fits and plays', async ({
    onTestFinished,
    signal,
  }) => {
    const source = await loadVideoFixture(phoneVideoUrl);
    const encoded = await loadVideoFixture(completePhoneEncodingUrl);
    const { durationMs } = await readVideoMetadata(source);
    const maxBytes = 250_000;
    const videoBitsPerSecond = 300_000;
    expect(source.size).toBeGreaterThan(maxBytes);

    signal.throwIfAborted();
    const { start, nativeOutput } = encoderEmitsOnly(encoded);
    onTestFinished(() => {
      start.mockRestore();
    });
    const capture = vi.spyOn(HTMLCanvasElement.prototype, 'captureStream');
    onTestFinished(() => {
      capture.mockRestore();
    });

    const outcome = await prepareVideoFile(
      source,
      options({ maxBytes, videoBitsPerSecond, signal }),
    );

    if (outcome.status !== 'finished') throw new Error(`not prepared: ${JSON.stringify(outcome)}`);
    expect(nativeOutput.size).toBeLessThanOrEqual(maxBytes);
    expect(start.mock.contexts[0]).toMatchObject({ videoBitsPerSecond });
    expect(outcome.recording.blob.size).toBeLessThanOrEqual(maxBytes);
    expect(outcome.recording.blob.type).toBe('video/webm');
    expect(outcome.recording.endReason).toBe('stopped');
    expect(outcome.recording.durationMs).toBe(durationMs);
    expect(capture.mock.contexts[0]).toMatchObject({ width: 576, height: 1280 });
    expect(await readVideoMetadata(outcome.recording.blob)).toMatchObject({
      width: 576,
      height: 1280,
    });
    expect(await outcome.recording.blob.arrayBuffer()).toStrictEqual(await encoded.arrayBuffer());
  });

  test('cuts a video longer than the time allowed', async () => {
    const source = await loadVideoFixture(smallVideoUrl);
    const { durationMs } = await readVideoMetadata(source);
    const maxMs = 1000;
    expect(durationMs).toBeGreaterThan(maxMs);

    const outcome = await prepareVideoFile(source, options({ maxMs }));

    if (outcome.status !== 'finished') throw new Error(`not prepared: ${JSON.stringify(outcome)}`);
    expect(outcome.recording.endReason).toBe('time-limit');
    expect(outcome.recording.durationMs).toBe(maxMs);
    await readVideoMetadata(outcome.recording.blob);
  });

  test('cuts a video whose encoding outgrows the room left, and keeps what fits', async ({
    onTestFinished,
    signal,
  }) => {
    const source = await loadVideoFixture(sizeChunksUrl);
    const firstChunk = source.slice(0, 135_374);
    const trailingChunks = source.slice(firstChunk.size);
    expect(trailingChunks.size).toBeGreaterThan(0);

    const nativeStart = MediaRecorder.prototype.start;
    const start = vi.spyOn(MediaRecorder.prototype, 'start').mockImplementation(function (
      this: MediaRecorder,
    ) {
      const onDataAvailable = this.ondataavailable;
      this.ondataavailable = () => {
        this.ondataavailable = onDataAvailable;
        this.dispatchEvent(new BlobEvent('dataavailable', { data: firstChunk }));
        this.dispatchEvent(new BlobEvent('dataavailable', { data: trailingChunks }));
      };
      nativeStart.call(this);
    });
    onTestFinished(() => {
      start.mockRestore();
    });

    const outcome = await prepareVideoFile(
      source,
      options({ maxBytes: firstChunk.size, headroomBytes: 0, signal }),
    );

    if (outcome.status !== 'finished') throw new Error(`not prepared: ${JSON.stringify(outcome)}`);
    expect(outcome.recording.endReason).toBe('size-limit');
    expect(await outcome.recording.blob.arrayBuffer()).toStrictEqual(
      await firstChunk.arrayBuffer(),
    );
    expect(outcome.recording.durationMs).toBe((await readVideoMetadata(firstChunk)).durationMs);
  });

  test('keeps what was encoded when playback ends first, reports its real length, and says it ends early', async ({
    onTestFinished,
    signal,
  }) => {
    const source = await loadVideoFixture(phoneVideoUrl);
    const encoded = await loadVideoFixture(shortPhoneEncodingUrl);
    signal.throwIfAborted();
    const { start } = encoderEmitsOnly(encoded);
    onTestFinished(() => {
      start.mockRestore();
    });
    const sourceMs = (await readVideoMetadata(source)).durationMs;
    const encodedMs = (await readVideoMetadata(encoded)).durationMs;
    expect(sourceMs - encodedMs).toBeGreaterThan(500);

    const outcome = await prepareVideoFile(source, options({ signal }));

    if (outcome.status !== 'finished') throw new Error(`not prepared: ${JSON.stringify(outcome)}`);
    expect(await outcome.recording.blob.arrayBuffer()).toStrictEqual(await encoded.arrayBuffer());
    expect(outcome.recording.endReason).toBe('incomplete');
    expect(outcome.recording.durationMs).toBe(encodedMs);
  });

  test('still attaches the video at its played length when the browser cannot read the result back', async ({
    onTestFinished,
    signal,
  }) => {
    const source = await loadVideoFixture(smallVideoUrl);
    const unreadable = new Blob([new Uint8Array(4096).fill(7)], { type: 'video/webm' });
    const { start } = encoderEmitsOnly(unreadable);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      start.mockRestore();
      warn.mockRestore();
    });
    const { durationMs } = await readVideoMetadata(source);

    const outcome = await prepareVideoFile(source, options({ signal }));

    if (outcome.status !== 'finished') throw new Error(`not prepared: ${JSON.stringify(outcome)}`);
    expect(await outcome.recording.blob.arrayBuffer()).toStrictEqual(
      await unreadable.arrayBuffer(),
    );
    expect(outcome.recording.endReason).toBe('stopped');
    expect(outcome.recording.durationMs).toBe(durationMs);
    expect(warn).toHaveBeenCalledWith(
      '[bug-report] the prepared video could not be read back to measure it',
      { playedMs: durationMs, endReason: 'stopped' },
    );
  });

  test('pauses while the page is hidden and finishes the whole video once it is back', async ({
    onTestFinished,
    signal,
  }) => {
    const source = await loadVideoFixture(smallVideoUrl);
    const { durationMs } = await readVideoMetadata(source);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    onTestFinished(() => {
      visibility.mockRestore();
    });
    const setVisibility = (state: DocumentVisibilityState) => {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event('visibilitychange'));
    };
    let hiddenAt: number | undefined;
    let elapsedWhileHidden: number | undefined;

    const outcome = await prepareVideoFile(
      source,
      options({
        signal,
        onProgress: ({ elapsedMs }) => {
          if (hiddenAt === undefined && elapsedMs > 0) {
            hiddenAt = elapsedMs;
            setVisibility('hidden');
          } else if (document.visibilityState === 'hidden') {
            elapsedWhileHidden = elapsedMs;
            setVisibility('visible');
          }
        },
      }),
    );

    if (outcome.status !== 'finished') throw new Error(`not prepared: ${JSON.stringify(outcome)}`);
    expect(hiddenAt).toBeGreaterThan(0);
    expect(elapsedWhileHidden).toBe(hiddenAt);
    expect(outcome.recording.endReason).toBe('stopped');
    expect(outcome.recording.durationMs).toBe(durationMs);
  });

  test('refuses a file the browser cannot play', async () => {
    const garbage = new Blob([new Uint8Array(4096).fill(7)], { type: 'video/mp4' });

    expect(await prepareVideoFile(garbage, options())).toEqual({
      status: 'failed',
      reason: 'unreadable',
    });
  });

  test('stops re-encoding when cancelled partway', async () => {
    const source = await loadVideoFixture(smallVideoUrl);
    const controller = new AbortController();

    const outcome = prepareVideoFile(
      source,
      options({
        signal: controller.signal,
        onProgress: ({ elapsedMs }) => {
          if (elapsedMs > 300) controller.abort();
        },
      }),
    );

    expect(await outcome).toEqual({ status: 'cancelled' });
  });
});
