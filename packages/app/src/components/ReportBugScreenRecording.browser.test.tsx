import type {
  OkBugReportCreateResult,
  OkBugReportSendResult,
  ReportBundleSummary,
} from '@inkeep/openknowledge-core';
import { CLOUD_REPORT_MULTIPART_BYTES } from '@inkeep/openknowledge-core/bug-report-consent';
import {
  CLOUD_SCREEN_RECORDING_BITS_PER_SECOND,
  DESKTOP_SCREEN_RECORDING_BITS_PER_SECOND,
  type ScreenRecordingOptions,
  type ScreenRecordingOutcome,
  type ScreenRecordingSession,
  type ScreenRecordingStart,
} from '@inkeep/openknowledge-core/bug-report-recorder';
import type {
  OkBugReportSendInput,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  MAX_BUG_REPORT_RECORDING_BYTES,
  MAX_BUG_REPORT_RECORDING_MS,
} from '@inkeep/openknowledge-core/logger-types';
import { act, cleanup, fireEvent, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { BUG_REPORT_NO_CAPTURE, type BugReportCapture } from '@/lib/bug-report-capture';
import { bugReportSendManager } from '@/lib/bug-report-send-manager';
import type { VideoFileOptions, VideoFileOutcome } from '@/lib/bug-report-video-file';
import { CLOUD_APP_REPORT_OVERHEAD_BYTES } from '@/lib/cloud-bug-report';
import { cloudBugReportSendManager } from '@/lib/cloud-bug-report-send';
import { registerDetailedDiagnosticsProvider } from '@/lib/detailed-diagnostics-provider';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ReportBugDialog } from './ReportBugDialog';
import { DESKTOP_SCREEN_RECORDING_LIMITS, useScreenRecording } from './ReportBugScreenRecording';

interface PendingStart {
  readonly options: ScreenRecordingOptions;
  resolve(start: ScreenRecordingStart): void;
  failAfterHidingDialog(reason: string): Promise<void>;
}

const recorder = vi.hoisted(() => ({
  supported: true,
  starts: [] as PendingStart[],
  dialogPresentAtStart: [] as boolean[],
}));

vi.mock('@inkeep/openknowledge-core/bug-report-recorder', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inkeep/openknowledge-core/bug-report-recorder')>()),
  canRecordScreen: () => recorder.supported,
  startScreenRecording: (options: ScreenRecordingOptions) =>
    new Promise<ScreenRecordingStart>((resolve) => {
      recorder.starts.push({
        options,
        resolve(start) {
          if (start.status !== 'recording' || options.beforeStart === undefined) {
            resolve(start);
            return;
          }
          options.beforeStart().then(
            () => {
              recorder.dialogPresentAtStart.push(
                document.querySelector('[role="dialog"]') !== null,
              );
              resolve(start);
            },
            () => resolve({ status: 'failed', reason: 'start-aborted' }),
          );
        },
        async failAfterHidingDialog(reason) {
          if (options.beforeStart === undefined)
            throw new Error('the capture did not hide the dialog');
          await options.beforeStart();
          recorder.dialogPresentAtStart.push(document.querySelector('[role="dialog"]') !== null);
          resolve({ status: 'failed', reason });
        },
      });
    }),
}));

const videoFiles = vi.hoisted(() => ({
  compressible: true,
  calls: [] as {
    file: Blob;
    options: VideoFileOptions;
    resolve(outcome: VideoFileOutcome): void;
  }[],
}));

vi.mock('@/lib/bug-report-video-file', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bug-report-video-file')>()),
  canCompressVideo: () => videoFiles.compressible,
  prepareVideoFile: (file: Blob, options: VideoFileOptions) =>
    new Promise<VideoFileOutcome>((resolve) => {
      videoFiles.calls.push({ file, options, resolve });
    }),
}));

const RECORDED = new Uint8Array(Array.from({ length: 2048 }, (_, index) => index % 251));
const HINT = 'Screenshots, images and recordings are sent as they are, so check them first.';
const CLOUD_HINT =
  'Screenshots, images and recordings are sent as they are, so check them first. A recording also logs your keys and clicks (never the text you type) and how smoothly the page runs.';
const RECORDING_FAILED = "Couldn't record the screen. Try again.";

function fakeSession(
  recording: { durationMs: number; endReason?: 'stopped' | 'time-limit' | 'size-limit' } = {
    durationMs: 12_000,
  },
) {
  const { promise: done, resolve: settle } = Promise.withResolvers<ScreenRecordingOutcome>();
  const calls = { stop: 0, cancel: 0 };
  const finished: ScreenRecordingOutcome = {
    status: 'finished',
    recording: {
      blob: new Blob([RECORDED], { type: 'video/webm' }),
      contentType: 'video/webm',
      startedAt: 1_795_251_600_000,
      durationMs: recording.durationMs,
      endReason: recording.endReason ?? 'stopped',
      input: null,
      performance: null,
    },
  };
  const session: ScreenRecordingSession = {
    contentType: 'video/webm',
    done,
    stop() {
      calls.stop += 1;
      settle(finished);
    },
    cancel() {
      calls.cancel += 1;
      settle({ status: 'cancelled' });
    },
  };
  return {
    session,
    calls,
    finishOnItsOwn: () => settle(finished),
    failOnItsOwn: (reason: string) => settle({ status: 'failed', reason }),
  };
}

const SUMMARY: ReportBundleSummary = {
  level: 'standard',
  systemWide: false,
  projectSlug: 'demo-project',
  logSelection: 'matched',
  files: ['sysinfo.json', 'extra/recording.webm'],
  redactions: [],
  redactedLineCount: 0,
  generatedAt: '2026-10-15T00:00:00.000Z',
};
const CREATE_OK: OkBugReportCreateResult = {
  ok: true,
  zipPath: '/Users/tester/.openknowledge/bug-reports/2026-10-15T00-00-00-bugreport.zip',
  zipSizeBytes: 4096,
  summary: SUMMARY,
};

type CreateRequest = Parameters<OkDesktopBridge['bugReport']['create']>[0];

function installBridge() {
  const log = { createCalls: [] as CreateRequest[], sendCalls: [] as OkBugReportSendInput[] };
  const bridge = {
    platform: 'darwin',
    bugReport: {
      create: (request: CreateRequest) => {
        log.createCalls.push(request);
        return Promise.resolve(CREATE_OK);
      },
      send: (request: OkBugReportSendInput): Promise<OkBugReportSendResult> => {
        log.sendCalls.push(request);
        return Promise.resolve({ ok: true, reference: 'OK-8H3KQD' });
      },
    },
    shell: { showItemInFolder: () => Promise.resolve() },
  };
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: bridge });
  return log;
}

async function renderDialog() {
  let setHostCapture: ((capture: BugReportCapture | null) => void) | null = null;
  function Host() {
    const [capture, setCapture] = useState<BugReportCapture | null>(BUG_REPORT_NO_CAPTURE);
    useEffect(() => {
      setHostCapture = setCapture;
    }, []);
    return (
      <TooltipProvider>
        <ReportBugDialog capture={capture} onClose={() => setCapture(null)} />
      </TooltipProvider>
    );
  }
  const view = renderWithI18n(<Host />);
  await screen.findByRole('dialog', {}, { timeout: 15_000 });
  return {
    view,
    setOpen: (open: boolean) =>
      act(() => {
        setHostCapture?.(open ? BUG_REPORT_NO_CAPTURE : null);
      }),
    land: (capture: BugReportCapture) =>
      act(() => {
        setHostCapture?.(capture);
      }),
  };
}

function recordButton() {
  return screen.getByRole('button', { name: 'Record screen' });
}

function recordAgainButton() {
  return screen.getByRole('button', { name: 'Record again' });
}

async function beginRecording(session: ScreenRecordingSession) {
  fireEvent.click(recordButton());
  const pending = recorder.starts.at(-1);
  if (pending === undefined) throw new Error('the click did not start a capture');
  await act(async () => {
    pending.resolve({ status: 'recording', session });
  });
  await screen.findByRole('button', { name: 'Stop recording' });
  return pending;
}

async function recordAndStop(session = fakeSession()) {
  const pending = await beginRecording(session.session);
  await userEvent.click(screen.getByRole('button', { name: 'Stop recording' }));
  await screen.findByRole('dialog');
  return pending;
}

function description(element: Element | null) {
  const ids = element?.getAttribute('aria-describedby')?.split(' ') ?? [];
  return ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
}

function previewButton() {
  return screen.queryByRole('button', { name: 'Enlarge screen recording' });
}

describe('ReportBugDialog screen recording', () => {
  let createObjectURL: MockInstance<typeof URL.createObjectURL>;
  let revokeObjectURL: MockInstance<typeof URL.revokeObjectURL>;

  function previewUrl(): string {
    const created = createObjectURL.mock.results[0];
    if (created?.type !== 'return') throw new Error('no preview URL was created');
    return created.value;
  }

  beforeEach(() => {
    recorder.supported = true;
    recorder.starts = [];
    recorder.dialogPresentAtStart = [];
    createObjectURL = vi.spyOn(URL, 'createObjectURL');
    revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL');
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    await vi.waitFor(() => {
      expect(bugReportSendManager.getSnapshot().some((op) => op.status === 'sending')).toBe(false);
    });
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  });

  test('offers no recording control where screen capture is unavailable', async () => {
    recorder.supported = false;
    installBridge();
    await renderDialog();
    expect(screen.queryByRole('button', { name: 'Record screen' })).toBeNull();
    expect(screen.queryByText(HINT)).toBeNull();
  });

  test('starts capture inside the click, hides the dialog, and shows a focused stop pill', async () => {
    installBridge();
    await renderDialog();
    expect(screen.getByText(HINT)).not.toBeNull();
    expect(description(recordButton())).toBe(HINT);

    fireEvent.click(recordButton());
    expect(recorder.starts).toHaveLength(1);
    expect(recorder.starts[0]?.options).toMatchObject({
      maxMs: 60_000,
      maxBytes: 16 * 1024 * 1024,
      videoBitsPerSecond: 1_500_000,
      width: { ideal: 1280, max: 1920 },
    });
    expect(recordButton().hasAttribute('disabled')).toBe(true);

    const { session } = fakeSession();
    await act(async () => {
      recorder.starts[0]?.resolve({ status: 'recording', session });
    });
    await screen.findByRole('button', { name: 'Stop recording' });

    expect(recorder.dialogPresentAtStart).toEqual([false]);
    expect(screen.queryByRole('dialog')).toBeNull();
    const pill = screen.getByText('Recording the screen').closest('[role="status"]');
    if (pill === null) throw new Error('the recording pill is not a status region');
    expect(pill.textContent).toContain('Recording 0:00 / 1:00');
    const stop = screen.getByRole('button', { name: 'Stop recording' });
    await vi.waitFor(() => expect(document.activeElement).toBe(stop));

    await act(async () => {
      recorder.starts[0]?.options.onProgress?.({ elapsedMs: 12_400, bytes: 1000 });
    });
    expect(pill.textContent).toContain('Recording 0:12 / 1:00');
  });

  test('brings the dialog back with the draft and a preview after stop, and sends the recording', async () => {
    const log = installBridge();
    await renderDialog();
    await userEvent.type(screen.getByRole('textbox', { name: /what happened/i }), 'Keep me');

    const recording = fakeSession();
    await recordAndStop(recording);

    expect(recording.calls.stop).toBe(1);
    expect(screen.queryByText('Recording the screen')).toBeNull();
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: /what happened/i }).value).toBe(
      'Keep me',
    );
    expect(screen.getByText('0:12 · 2 KB')).not.toBeNull();
    expect(recordAgainButton()).not.toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Enlarge screen recording' }));
    const preview = (await screen.findByLabelText('Screen recording')) as HTMLVideoElement;
    expect(preview.getAttribute('src')).toBe(previewUrl());
    expect(preview.muted).toBe(true);
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Screen recording preview' })).toBeNull(),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    await screen.findByRole('heading', { name: 'Review your report' });
    const sent = log.createCalls[0]?.recording;
    expect(sent?.contentType).toBe('video/webm');
    expect(Array.from(sent?.bytes ?? [])).toEqual(Array.from(RECORDED));

    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(log.sendCalls[0]?.includeRecording).toBe(true);
    expect(revokeObjectURL).toHaveBeenCalledWith(previewUrl());
  });

  test('says when a cap ended the recording', async () => {
    installBridge();
    await renderDialog();
    const capped = fakeSession({ durationMs: 60_000, endReason: 'time-limit' });
    await beginRecording(capped.session);
    await act(async () => {
      capped.finishOnItsOwn();
    });
    await screen.findByRole('dialog');
    const notice = screen.getByText('Stopped at the one-minute limit.');
    expect(notice.clientWidth).toBeGreaterThan(0);
    expect(notice.scrollWidth).toBeLessThanOrEqual(notice.clientWidth);
    expect(screen.getByText('1:00 · 2 KB')).not.toBeNull();
    expect(document.activeElement).toBe(recordAgainButton());
  });

  test.each([
    ['a stopped take', { durationMs: 12_000 }, ['0:12 · 2 KB']],
    [
      'a take ended by the time limit',
      { durationMs: 60_000, endReason: 'time-limit' as const },
      ['1:00 · 2 KB', 'Stopped at the one-minute limit.'],
    ],
  ])(
    'after %s the focused Record again button describes the take',
    async (_label, take, announced) => {
      installBridge();
      await renderDialog();
      await recordAndStop(fakeSession(take));

      expect(document.activeElement).toBe(recordAgainButton());
      for (const text of announced) expect(description(document.activeElement)).toContain(text);
    },
  );

  test('removing the recording leaves it out of the report', async () => {
    const log = installBridge();
    await renderDialog();
    await recordAndStop();

    await userEvent.click(screen.getByRole('button', { name: 'Remove screen recording' }));
    expect(revokeObjectURL).toHaveBeenCalledWith(previewUrl());
    expect(previewButton()).toBeNull();
    expect(recordButton()).not.toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    await screen.findByRole('heading', { name: 'Review your report' });
    expect(log.createCalls[0]?.recording).toBeUndefined();
  });

  test('finishing puts focus on Record again, and removing puts it on Record screen', async () => {
    installBridge();
    await renderDialog();
    await recordAndStop();
    expect(document.activeElement).toBe(recordAgainButton());

    await userEvent.click(screen.getByRole('button', { name: 'Remove screen recording' }));
    expect(document.activeElement).toBe(recordButton());
  });

  test('removing the recording moves focus once, straight to Record screen', async () => {
    installBridge();
    await renderDialog();
    await recordAndStop();
    const focused: Element[] = [];
    const track = (event: FocusEvent) => {
      if (event.target instanceof Element) focused.push(event.target);
    };
    document.addEventListener('focusin', track);
    try {
      await userEvent.click(screen.getByRole('button', { name: 'Remove screen recording' }));
      await vi.waitFor(() => expect(document.activeElement).toBe(recordButton()));
    } finally {
      document.removeEventListener('focusin', track);
    }
    expect(
      focused.map((element) => element.getAttribute('aria-label') ?? element.textContent),
    ).toEqual(['Remove screen recording', 'Record screen']);
  });

  test.each([
    [
      'the pill Cancel button',
      async () => {
        await userEvent.click(screen.getByRole('button', { name: 'Cancel recording' }));
      },
    ],
    [
      'Escape on the pill',
      async () => {
        await userEvent.keyboard('{Escape}');
      },
    ],
  ])('%s discards the take and keeps the earlier recording', async (_label, cancelTake) => {
    installBridge();
    await renderDialog();
    await recordAndStop();
    const retake = fakeSession({ durationMs: 30_000 });
    fireEvent.click(recordAgainButton());
    await act(async () => {
      recorder.starts[1]?.resolve({ status: 'recording', session: retake.session });
    });
    await screen.findByRole('button', { name: 'Stop recording' });
    expect(recorder.dialogPresentAtStart).toEqual([false, false]);
    expect(screen.queryByRole('dialog')).toBeNull();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Stop recording' })),
    );

    await cancelTake();

    expect(retake.calls.cancel).toBe(1);
    expect(retake.calls.stop).toBe(0);
    await screen.findByRole('dialog');
    expect(screen.queryByText('Recording the screen')).toBeNull();
    expect(previewButton()).not.toBeNull();
    expect(screen.getByText('0:12 · 2 KB')).not.toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(recordAgainButton());
  });

  test('a take that fails after it started brings the dialog back with the error', async () => {
    installBridge();
    await renderDialog();
    const broken = fakeSession();
    await beginRecording(broken.session);
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => {
      broken.failOnItsOwn('recorder-error');
    });
    await screen.findByRole('dialog');
    expect(screen.queryByText('Recording the screen')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(RECORDING_FAILED);
    expect(previewButton()).toBeNull();
    expect(document.activeElement).toBe(recordButton());
    expect(description(document.activeElement)).toBe(`${RECORDING_FAILED} ${HINT}`);
  });

  async function failToStart() {
    await act(async () => {
      recorder.starts[1]?.resolve({ status: 'failed', reason: 'NotReadableError' });
    });
  }

  async function failAfterStarting() {
    const broken = fakeSession();
    await act(async () => {
      recorder.starts[1]?.resolve({ status: 'recording', session: broken.session });
    });
    await screen.findByRole('button', { name: 'Stop recording' });
    await act(async () => {
      broken.failOnItsOwn('empty');
    });
    await screen.findByRole('dialog');
  }

  test.each([
    ['fails to start', failToStart],
    ['fails after it started', failAfterStarting],
  ])('a re-record that %s keeps the earlier recording attached', async (_label, failTake) => {
    const log = installBridge();
    await renderDialog();
    await recordAndStop();
    fireEvent.click(recordAgainButton());
    await failTake();

    expect(screen.getByRole('alert').textContent).toBe(RECORDING_FAILED);
    expect(previewButton()).not.toBeNull();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(document.activeElement).toBe(recordAgainButton()));

    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    await screen.findByRole('heading', { name: 'Review your report' });
    expect(Array.from(log.createCalls[0]?.recording?.bytes ?? [])).toEqual(Array.from(RECORDED));
  });

  test.each([
    ['fails to start', failToStart],
    ['fails after it started', failAfterStarting],
  ])(
    'after a re-record that %s the focused Record again button reads the error and the kept take',
    async (_label, failTake) => {
      installBridge();
      await renderDialog();
      await recordAndStop();
      fireEvent.click(recordAgainButton());
      await failTake();

      await vi.waitFor(() => {
        expect(document.activeElement).toBe(recordAgainButton());
        expect(description(document.activeElement)).toContain(RECORDING_FAILED);
        expect(description(document.activeElement)).toContain('0:12 · 2 KB');
      });
    },
  );

  test('a cancelled picker returns to the dialog silently', async () => {
    installBridge();
    await renderDialog();
    fireEvent.click(recordButton());
    await act(async () => {
      recorder.starts[0]?.resolve({ status: 'cancelled' });
    });
    expect(screen.getByRole('dialog')).not.toBeNull();
    expect(recordButton().hasAttribute('disabled')).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('recording again and cancelling keeps the earlier recording', async () => {
    installBridge();
    await renderDialog();
    await recordAndStop();

    fireEvent.click(recordAgainButton());
    await act(async () => {
      recorder.starts[1]?.resolve({ status: 'cancelled' });
    });
    expect(previewButton()).not.toBeNull();
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });

  test.each([
    ['system-denied', 'Screen recording is blocked in your system settings.'],
    ['NotReadableError', RECORDING_FAILED],
  ])('a %s failure keeps the dialog open with a short message', async (reason, message) => {
    installBridge();
    await renderDialog();
    fireEvent.click(recordButton());
    await act(async () => {
      recorder.starts[0]?.resolve({ status: 'failed', reason });
    });
    expect(screen.getByRole('dialog')).not.toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(message);
  });

  test('closing the dialog while recording stops the capture and discards it', async () => {
    installBridge();
    const { setOpen } = await renderDialog();
    const live = fakeSession();
    await beginRecording(live.session);

    await setOpen(false);
    expect(live.calls.cancel).toBe(1);
    expect(screen.queryByText('Recording the screen')).toBeNull();

    await setOpen(true);
    await screen.findByRole('dialog');
    expect(recordButton()).not.toBeNull();
    expect(previewButton()).toBeNull();
  });

  test('cancelling the dialog discards a finished recording', async () => {
    installBridge();
    await renderDialog();
    await recordAndStop();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(revokeObjectURL).toHaveBeenCalledWith(previewUrl());
  });

  test('unmounting mid-recording stops the capture', async () => {
    installBridge();
    const { view } = await renderDialog();
    const live = fakeSession();
    await beginRecording(live.session);
    view.unmount();
    expect(live.calls.cancel).toBe(1);
  });

  test('a capture granted after the dialog closed never starts recording', async () => {
    installBridge();
    const { setOpen } = await renderDialog();
    fireEvent.click(recordButton());
    await setOpen(false);
    const late = fakeSession();
    await act(async () => {
      recorder.starts[0]?.resolve({ status: 'recording', session: late.session });
    });
    expect(recorder.dialogPresentAtStart).toEqual([]);
    expect(late.calls.cancel).toBe(0);
    expect(screen.queryByText('Recording the screen')).toBeNull();
  });

  test('a capture whose dialog closes while it waits for the dialog to leave never starts', async () => {
    installBridge();
    const { setOpen } = await renderDialog();
    fireEvent.click(recordButton());
    const pending = recorder.starts[0];
    if (pending === undefined) throw new Error('the click did not start a capture');
    const waiting = pending.options.beforeStart?.();
    if (waiting === undefined) throw new Error('the capture does not wait for the dialog');
    const settled = waiting.then(
      () => 'started',
      () => 'abandoned',
    );
    await setOpen(false);
    expect(await settled).toBe('abandoned');
  });

  test('a start that fails after the dialog was hidden brings the dialog back with the error', async () => {
    installBridge();
    await renderDialog();
    fireEvent.click(recordButton());
    const pending = recorder.starts[0];
    if (pending === undefined) throw new Error('the click did not start a capture');
    await act(async () => {
      void pending.failAfterHidingDialog('recorder-start-failed');
    });
    await screen.findByRole('alert');
    expect(recorder.dialogPresentAtStart).toEqual([false]);
    expect(screen.getByRole('dialog')).not.toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(RECORDING_FAILED);
    expect(screen.queryByText('Recording the screen')).toBeNull();
    expect(recordButton().hasAttribute('disabled')).toBe(false);
    expect(screen.getByRole('button', { name: 'Create report' }).hasAttribute('disabled')).toBe(
      false,
    );
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(recordButton());
      expect(description(document.activeElement)).toBe(`${RECORDING_FAILED} ${HINT}`);
    });
  });
});

describe('recording limits follow where the report is sent', () => {
  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  });

  test('on a Cloud web page a take is sized to fit what the Cloud intake accepts', async () => {
    recorder.supported = true;
    recorder.starts = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    await renderDialog();
    fireEvent.click(recordButton());
    const options = recorder.starts.at(-1)?.options;
    expect(options?.videoBitsPerSecond).toBe(CLOUD_SCREEN_RECORDING_BITS_PER_SECOND);
    expect(options?.maxBytes).toBeLessThanOrEqual(
      CLOUD_REPORT_MULTIPART_BYTES - CLOUD_APP_REPORT_OVERHEAD_BYTES,
    );
    expect(options?.maxMs).toBeLessThan(MAX_BUG_REPORT_RECORDING_MS);
  });

  test('on a Cloud web page attached images shrink the room left for a take', async () => {
    recorder.supported = true;
    recorder.starts = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    await renderDialog();
    const picker = document.querySelector<HTMLInputElement>('input[type="file"][accept*="image/"]');
    if (picker === null) throw new Error('no image picker');
    const image = new File([new Uint8Array(1024 * 1024)], 'big.png', { type: 'image/png' });
    await userEvent.upload(picker, image);
    fireEvent.click(recordButton());
    const options = recorder.starts.at(-1)?.options;
    expect(options?.maxBytes).toBe(
      CLOUD_REPORT_MULTIPART_BYTES - CLOUD_APP_REPORT_OVERHEAD_BYTES - image.size,
    );
  });

  test('on a Cloud web page a report too large for the intake is stopped before Send', async ({
    onTestFinished,
  }) => {
    recorder.supported = true;
    recorder.starts = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    const request = vi.spyOn(window, 'fetch');
    renderWithI18n(<BaseToaster />);
    onTestFinished(() => toast.clearAll());
    await renderDialog();
    const huge = new Uint8Array(CLOUD_REPORT_MULTIPART_BYTES);
    const { promise: done, resolve: settle } = Promise.withResolvers<ScreenRecordingOutcome>();
    const session: ScreenRecordingSession = {
      contentType: 'video/webm',
      done,
      stop: () =>
        settle({
          status: 'finished',
          recording: {
            blob: new Blob([huge], { type: 'video/webm' }),
            contentType: 'video/webm',
            startedAt: 1_795_251_600_000,
            durationMs: 50_000,
            endReason: 'stopped',
            input: null,
            performance: null,
          },
        }),
      cancel: () => settle({ status: 'cancelled' }),
    };
    await beginRecording(session);
    await userEvent.click(screen.getByRole('button', { name: 'Stop recording' }));
    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' });
    act(() => {
      toast.show({ title: 'Earlier notice', lifetime: { kind: 'until-closed' } });
    });
    expect(shownNotices().map(({ title }) => title)).toEqual(['Earlier notice']);
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toBeVisible();
    expect(alert.textContent).toContain(
      'The screen recording and images together are too large to send. Remove one and try again.',
    );
    expect(alert.textContent).not.toContain('bug-report');
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByRole('region', { name: 'Notifications' })).toBeInTheDocument();
    expect(shownNotices().map(({ title }) => title)).toEqual(['Earlier notice']);
    expect(within(dialog).queryByRole('button', { name: 'Copy message' })).toBeNull();
  });

  test('on a Cloud web page a screenshot that lands during a take sized to the room left does not stop the report from sending', async ({
    onTestFinished,
  }) => {
    recorder.supported = true;
    recorder.starts = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    const start = vi
      .spyOn(cloudBugReportSendManager, 'start')
      .mockImplementation(() => ({}) as ReturnType<typeof cloudBugReportSendManager.start>);
    onTestFinished(() => start.mockRestore());
    const { land } = await renderDialog();

    fireEvent.click(recordButton());
    const pending = recorder.starts.at(-1);
    if (pending === undefined) throw new Error('the click did not start a capture');
    const take = new Blob(
      [new Uint8Array(pending.options.maxBytes - pending.options.headroomBytes)],
      {
        type: 'video/webm',
      },
    );
    const { promise: done, resolve: settle } = Promise.withResolvers<ScreenRecordingOutcome>();
    await act(async () => {
      pending.resolve({
        status: 'recording',
        session: {
          contentType: 'video/webm',
          done,
          stop: () =>
            settle({
              status: 'finished',
              recording: {
                blob: take,
                contentType: 'video/webm',
                startedAt: 1_795_251_600_000,
                durationMs: 50_000,
                endReason: 'size-limit',
                input: null,
                performance: null,
              },
            }),
          cancel: () => settle({ status: 'cancelled' }),
        },
      });
    });
    await screen.findByRole('button', { name: 'Stop recording' });

    land({
      screenshot: {
        dataUrl: `data:image/png;base64,${'A'.repeat(600_000)}`,
        width: 1440,
        height: 900,
      },
      pointerMarked: false,
    });

    await userEvent.click(screen.getByRole('button', { name: 'Stop recording' }));
    await screen.findByRole('dialog', { name: 'Report a bug' });
    expect(previewButton()).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(
      screen.queryByText(
        'The screen recording and images together are too large to send. Remove one and try again.',
      ),
    ).toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
    const draft = start.mock.calls[0]?.[0];
    expect(draft?.consent.screenRecording).toBe(true);
    expect(draft?.recording?.blob).toBe(take);
  });

  test('on a Cloud web page a screenshot that lands during a take with room left beside it is sent with the take', async ({
    onTestFinished,
  }) => {
    recorder.supported = true;
    recorder.starts = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    const start = vi
      .spyOn(cloudBugReportSendManager, 'start')
      .mockImplementation(() => ({}) as ReturnType<typeof cloudBugReportSendManager.start>);
    onTestFinished(() => start.mockRestore());
    const { land } = await renderDialog();
    const take = fakeSession();
    await beginRecording(take.session);

    const shot = {
      dataUrl: `data:image/png;base64,${'A'.repeat(600_000)}`,
      width: 1440,
      height: 900,
    };
    land({ screenshot: shot, pointerMarked: false });

    await userEvent.click(screen.getByRole('button', { name: 'Stop recording' }));
    await screen.findByRole('dialog', { name: 'Report a bug' });
    expect(previewButton()).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(start).toHaveBeenCalledTimes(1);
    const draft = start.mock.calls[0]?.[0];
    expect(draft?.consent.screenshot).toBe(true);
    expect(draft?.screenshot).toEqual(shot);
    expect(draft?.consent.screenRecording).toBe(true);
    expect(draft?.recording?.blob.size).toBe(RECORDED.byteLength);
  });

  test('on a Cloud web page a screenshot left out for a take that filled the report is sent once the take is removed', async ({
    onTestFinished,
  }) => {
    recorder.supported = true;
    recorder.starts = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    const start = vi
      .spyOn(cloudBugReportSendManager, 'start')
      .mockImplementation(() => ({}) as ReturnType<typeof cloudBugReportSendManager.start>);
    onTestFinished(() => start.mockRestore());
    const { land } = await renderDialog();

    fireEvent.click(recordButton());
    const pending = recorder.starts.at(-1);
    if (pending === undefined) throw new Error('the click did not start a capture');
    const { promise: done, resolve: settle } = Promise.withResolvers<ScreenRecordingOutcome>();
    await act(async () => {
      pending.resolve({
        status: 'recording',
        session: {
          contentType: 'video/webm',
          done,
          stop: () =>
            settle({
              status: 'finished',
              recording: {
                blob: new Blob(
                  [new Uint8Array(pending.options.maxBytes - pending.options.headroomBytes)],
                  { type: 'video/webm' },
                ),
                contentType: 'video/webm',
                startedAt: 1_795_251_600_000,
                durationMs: 50_000,
                endReason: 'size-limit',
                input: null,
                performance: null,
              },
            }),
          cancel: () => settle({ status: 'cancelled' }),
        },
      });
    });
    await screen.findByRole('button', { name: 'Stop recording' });

    const shot = {
      dataUrl: `data:image/png;base64,${'A'.repeat(600_000)}`,
      width: 1440,
      height: 900,
    };
    land({ screenshot: shot, pointerMarked: false });

    await userEvent.click(screen.getByRole('button', { name: 'Stop recording' }));
    await screen.findByRole('dialog', { name: 'Report a bug' });
    expect(previewButton()).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Enlarge automatic screenshot' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Remove screen recording' }));
    expect(
      await screen.findByRole('button', { name: 'Enlarge automatic screenshot' }),
    ).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(start).toHaveBeenCalledTimes(1);
    const draft = start.mock.calls[0]?.[0];
    expect(draft?.consent.screenshot).toBe(true);
    expect(draft?.screenshot).toEqual(shot);
    expect(draft?.recording).toBeNull();
  });

  test('on a Cloud web page a take that fills the report leaves no room for detailed diagnostics, and says so', async () => {
    recorder.supported = true;
    recorder.starts = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    const unregister = registerDetailedDiagnosticsProvider({
      summary: async () => ({ entries: 3, bytes: 4096, oldestAt: Date.now() }),
      preview: async () => [],
      export: async () => new Blob(),
      clear: async () => {},
    });
    try {
      await renderDialog();
      const full = new Uint8Array(CLOUD_REPORT_MULTIPART_BYTES - CLOUD_APP_REPORT_OVERHEAD_BYTES);
      const { promise: done, resolve: settle } = Promise.withResolvers<ScreenRecordingOutcome>();
      await beginRecording({
        contentType: 'video/webm',
        done,
        stop: () =>
          settle({
            status: 'finished',
            recording: {
              blob: new Blob([full], { type: 'video/webm' }),
              contentType: 'video/webm',
              startedAt: 1_795_251_600_000,
              durationMs: 50_000,
              endReason: 'size-limit',
              input: null,
              performance: null,
            },
          }),
        cancel: () => settle({ status: 'cancelled' }),
      });
      await userEvent.click(screen.getByRole('button', { name: 'Stop recording' }));
      await screen.findByRole('dialog');

      expect(
        await screen.findByText(
          'This report has no room left for it. Remove the screenshot, an image or the screen recording to include it.',
        ),
      ).not.toBeNull();
    } finally {
      act(() => unregister());
    }
  });

  test('on a Cloud web page a take logs the keys pressed while it records, and the dialog says so', async () => {
    recorder.supported = true;
    recorder.starts = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    await renderDialog();
    expect(description(recordButton())).toBe(CLOUD_HINT);
    fireEvent.click(recordButton());
    const logInput = recorder.starts.at(-1)?.options.logInput;
    if (logInput === undefined) throw new Error('the Cloud take keeps no input log');
    const log = logInput(Date.now());
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(log.stop().entries).toEqual([expect.objectContaining({ kind: 'key', key: 'Enter' })]);
  });

  test('on a Cloud web page a take also times the page while it records', async () => {
    recorder.supported = true;
    recorder.starts = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    await renderDialog();
    fireEvent.click(recordButton());
    const capturePerformance = recorder.starts.at(-1)?.options.capturePerformance;
    if (capturePerformance === undefined) throw new Error('the Cloud take times nothing');
    const startedAt = Date.now();

    const timing = await capturePerformance(startedAt).stop();

    expect(timing).toMatchObject({ format: 'ok-recording-performance/1', startedAt });
  });

  test('in the desktop app a take keeps no input log, and the dialog does not mention one', async () => {
    recorder.supported = true;
    recorder.starts = [];
    installBridge();
    await renderDialog();
    expect(description(recordButton())).toBe(HINT);
    fireEvent.click(recordButton());
    expect(recorder.starts.at(-1)?.options).not.toHaveProperty('logInput');
    expect(recorder.starts.at(-1)?.options).not.toHaveProperty('capturePerformance');
  });

  test('in the desktop app a take keeps the one-minute, 16 MiB desktop limits', async () => {
    recorder.supported = true;
    recorder.starts = [];
    installBridge();
    await renderDialog();
    fireEvent.click(recordButton());
    const options = recorder.starts.at(-1)?.options;
    expect(options?.videoBitsPerSecond).toBe(DESKTOP_SCREEN_RECORDING_BITS_PER_SECOND);
    expect(options?.maxBytes).toBe(MAX_BUG_REPORT_RECORDING_BYTES);
    expect(options?.maxMs).toBe(MAX_BUG_REPORT_RECORDING_MS);
  });
});

describe('useScreenRecording dialog wait', () => {
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  test('starts recording after a bounded wait when the dialog never reports that it left', async () => {
    recorder.supported = true;
    recorder.starts = [];
    recorder.dialogPresentAtStart = [];
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useScreenRecording({ active: true, limits: () => DESKTOP_SCREEN_RECORDING_LIMITS }),
    );
    act(() => result.current.start());
    const pending = recorder.starts[0];
    if (pending === undefined) throw new Error('start did not request a capture');
    const { session } = fakeSession();
    await act(async () => {
      pending.resolve({ status: 'recording', session });
    });
    expect(result.current.state.activity).toBe('starting');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(result.current.state.activity).toBe('starting');
    expect(recorder.dialogPresentAtStart).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(recorder.dialogPresentAtStart).toEqual([false]);
    expect(result.current.state.activity).toBe('recording');
  });
});

describe('on a Cloud web page in a browser that cannot record the screen', () => {
  const VIDEO_HINT =
    "This browser can't record the screen, so attach a video from your device's screen recorder instead. Screenshots, images and videos are sent as they are, so check them first.";

  beforeEach(() => {
    recorder.supported = false;
    recorder.starts = [];
    videoFiles.calls = [];
    videoFiles.compressible = true;
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function attachButton() {
    return screen.getByRole('button', { name: 'Attach a video' });
  }

  function videoTile() {
    return screen.queryByRole('button', { name: 'Enlarge video' });
  }

  async function chooseVideo(file = new File([RECORDED], 'screen.mp4', { type: 'video/mp4' })) {
    const picker = screen.getByLabelText<HTMLInputElement>('Choose a video');
    expect(picker.accept).toBe('video/*');
    await userEvent.upload(picker, file);
    const call = videoFiles.calls.at(-1);
    if (call === undefined) throw new Error('choosing a video did not start preparing it');
    return { file, call };
  }

  function prepared(call: { options: VideoFileOptions }) {
    return {
      status: 'finished' as const,
      recording: {
        blob: new Blob([RECORDED], { type: 'video/webm' }),
        contentType: 'video/webm' as const,
        startedAt: null,
        durationMs: call.options.maxMs,
        endReason: 'time-limit' as const,
        input: null,
        performance: null,
      },
    };
  }

  test('offers to attach a video made with the device instead of recording', async () => {
    await renderDialog();
    expect(screen.queryByRole('button', { name: 'Record screen' })).toBeNull();
    expect(screen.getByText(VIDEO_HINT)).not.toBeNull();
    expect(description(attachButton())).toBe(VIDEO_HINT);
  });

  test('offers nothing in a browser that can neither record the screen nor convert a video', async () => {
    videoFiles.compressible = false;
    await renderDialog();
    expect(screen.queryByRole('button', { name: 'Attach a video' })).toBeNull();
    expect(screen.queryByText(VIDEO_HINT)).toBeNull();
    expect(
      screen.getByText('Screenshots and images are sent as they are, so check them first.'),
    ).not.toBeNull();
  });

  test('prepares the chosen video to fit the report, shows it as a video, and sends it', async () => {
    const start = vi
      .spyOn(cloudBugReportSendManager, 'start')
      .mockImplementation(() => ({}) as ReturnType<typeof cloudBugReportSendManager.start>);
    await renderDialog();
    const { file, call } = await chooseVideo();

    expect(call.file).toBe(file);
    expect(call.options.videoBitsPerSecond).toBe(CLOUD_SCREEN_RECORDING_BITS_PER_SECOND);
    expect(call.options.maxBytes).toBeLessThanOrEqual(
      CLOUD_REPORT_MULTIPART_BYTES - CLOUD_APP_REPORT_OVERHEAD_BYTES,
    );
    expect(call.options.maxMs).toBeLessThan(MAX_BUG_REPORT_RECORDING_MS);
    expect(screen.getByRole('button', { name: 'Send report' }).hasAttribute('disabled')).toBe(true);
    const cancel = screen.getByRole('button', { name: 'Cancel preparing the video' });
    await vi.waitFor(() => expect(document.activeElement).toBe(cancel));
    expect(
      screen.getAllByRole('status').some((region) => region.textContent === 'Preparing the video'),
    ).toBe(true);

    await act(async () => {
      call.options.onProgress?.({ elapsedMs: 12_400, totalMs: 30_000 });
    });
    const clock = screen.getByText('Preparing video 0:12 / 0:30');
    expect(clock.closest('[aria-hidden="true"]')).not.toBeNull();

    const outcome = prepared(call);
    await act(async () => {
      call.resolve(outcome);
    });

    const take = await screen.findByText(/^Cut to 0:\d\d\.$/);
    expect(take.textContent).toBe(
      `Cut to 0:${String(Math.floor(call.options.maxMs / 1000)).padStart(2, '0')}.`,
    );
    expect(videoTile()).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Remove video' })).not.toBeNull();
    const again = screen.getByRole('button', { name: 'Choose another video' });
    await vi.waitFor(() => expect(document.activeElement).toBe(again));

    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    const draft = start.mock.calls[0]?.[0];
    expect(draft?.consent.screenRecording).toBe(true);
    expect(draft?.recording?.blob).toBe(outcome.recording.blob);
  });

  test('a screenshot that lands while a video is prepared to the room left does not stop the report from sending', async () => {
    const start = vi
      .spyOn(cloudBugReportSendManager, 'start')
      .mockImplementation(() => ({}) as ReturnType<typeof cloudBugReportSendManager.start>);
    const { land } = await renderDialog();
    const { call } = await chooseVideo();

    land({
      screenshot: {
        dataUrl: `data:image/png;base64,${'A'.repeat(600_000)}`,
        width: 1440,
        height: 900,
      },
      pointerMarked: false,
    });
    const outcome = prepared(call);
    const video = new Blob([new Uint8Array(call.options.maxBytes - call.options.headroomBytes)], {
      type: 'video/webm',
    });
    await act(async () => {
      call.resolve({ ...outcome, recording: { ...outcome.recording, blob: video } });
    });
    await screen.findByRole('button', { name: 'Remove video' });

    expect(
      screen.queryByText('The automatic screenshot was left out to make room for your images.'),
    ).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(
      screen.queryByText(
        'The screen recording and images together are too large to send. Remove one and try again.',
      ),
    ).toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
    const draft = start.mock.calls[0]?.[0];
    expect(draft?.consent.screenRecording).toBe(true);
    expect(draft?.recording?.blob).toBe(video);
  });

  test('a video whose preparation ends early shows its real length and says it ends early', async () => {
    await renderDialog();
    const { call } = await chooseVideo();
    const outcome = prepared(call);

    await act(async () => {
      call.resolve({
        ...outcome,
        recording: { ...outcome.recording, durationMs: 1_108, endReason: 'incomplete' },
      });
    });

    expect((await screen.findByText('Ends early.')).closest('[id]')?.textContent).toMatch(
      /^0:01 · .+Ends early\.$/,
    );
    expect(screen.queryByText(/^Cut to/)).toBeNull();
    expect(videoTile()).not.toBeNull();
  });

  test('cancelling stops preparing the video, and a result that arrives late is ignored', async () => {
    await renderDialog();
    const { call } = await chooseVideo();

    await userEvent.click(screen.getByRole('button', { name: 'Cancel preparing the video' }));

    expect(call.options.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(attachButton()));
    await act(async () => {
      call.resolve(prepared(call));
    });
    expect(videoTile()).toBeNull();
    expect(screen.getByRole('button', { name: 'Send report' }).hasAttribute('disabled')).toBe(
      false,
    );
  });

  test('closing the dialog while preparing stops it', async () => {
    const { setOpen } = await renderDialog();
    const { call } = await chooseVideo();

    setOpen(false);

    await vi.waitFor(() => expect(call.options.signal.aborted).toBe(true));
  });

  test.each([
    ['too-large', "Couldn't prepare the video. Try again."],
    ['stalled', "Couldn't prepare the video. Try again."],
    ['unreadable', "This video can't be played in this browser. Try an MP4 or WebM video."],
    ['timed-out', 'This video took too long to open. Try again.'],
    [
      'playback-blocked',
      "The browser wouldn't play the video to prepare it. If Low Power Mode is on, turn it off and try again.",
    ],
    ['unsupported', "This browser can't prepare videos for a report."],
  ] as const)('a video that fails as %s says why', async (reason, message) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await renderDialog();
    const { call } = await chooseVideo();

    await act(async () => {
      call.resolve({ status: 'failed', reason });
    });

    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(description(attachButton())).toContain(message);
    expect(videoTile()).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      '[bug-report] the attached video could not be prepared',
      expect.objectContaining({ reason, type: 'video/mp4', size: RECORDED.byteLength }),
    );
  });
});
