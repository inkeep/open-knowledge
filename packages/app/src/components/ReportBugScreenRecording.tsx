import {
  canRecordScreen,
  DESKTOP_SCREEN_RECORDING_BITS_PER_SECOND,
  SCREEN_RECORDING_CAPTURE,
  type ScreenRecording,
  type ScreenRecordingOptions,
  type ScreenRecordingSession,
  screenRecordingHeadroomBytes,
  startScreenRecording,
} from '@inkeep/openknowledge-core/bug-report-recorder';
import {
  BUG_REPORT_RECORDING_MIME_PREFERENCE,
  MAX_BUG_REPORT_RECORDING_BYTES,
  MAX_BUG_REPORT_RECORDING_MS,
  type OkBugReportRecordingInput,
} from '@inkeep/openknowledge-core/logger-types';
import { Trans, useLingui } from '@lingui/react/macro';
import { FileVideoIcon, VideoIcon } from 'lucide-react';
import { type ReactNode, type Ref, useEffect, useEffectEvent, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AttachmentTile } from '@/components/ImageAttachments';
import { Button } from '@/components/ui/base-button';
import {
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/base-tooltip';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { formatBundleSize } from '@/lib/bug-report-support';
import { prepareVideoFile, type VideoFileFailure } from '@/lib/bug-report-video-file';
import { cn } from '@/lib/utils';

type RecordingSource = 'screen' | 'file';

interface AcceptedRecording {
  readonly recording: ScreenRecording;
  readonly previewUrl: string;
  readonly limitMs: number;
  readonly source: RecordingSource;
}

type RecordingError =
  | { readonly kind: 'screen'; readonly reason: string }
  | { readonly kind: 'video'; readonly reason: VideoFileFailure };

type CaptureActivity = 'idle' | 'requesting' | 'starting' | 'recording' | 'preparing';

interface ScreenRecordingState {
  readonly activity: CaptureActivity;
  readonly accepted: AcceptedRecording | null;
  readonly error: RecordingError | null;
}

export interface ScreenRecordingLimits {
  readonly maxMs: number;
  readonly maxBytes: number;
  readonly videoBitsPerSecond: number;
  readonly headroomBytes: number;
}

const DESKTOP_SCREEN_RECORDING_HEADROOM_BYTES = screenRecordingHeadroomBytes(
  DESKTOP_SCREEN_RECORDING_BITS_PER_SECOND,
  SCREEN_RECORDING_CAPTURE.timesliceMs,
);

export const DESKTOP_SCREEN_RECORDING_LIMITS: ScreenRecordingLimits = {
  maxMs: MAX_BUG_REPORT_RECORDING_MS,
  maxBytes: MAX_BUG_REPORT_RECORDING_BYTES,
  videoBitsPerSecond: DESKTOP_SCREEN_RECORDING_BITS_PER_SECOND,
  headroomBytes: DESKTOP_SCREEN_RECORDING_HEADROOM_BYTES,
};

const DIALOG_EXIT_LIMIT_MS = 1000;

const IDLE: ScreenRecordingState = { activity: 'idle', accepted: null, error: null };

function formatRecordingClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export interface ScreenRecordingControl {
  readonly supported: boolean;
  readonly state: ScreenRecordingState;
  readonly elapsedMs: number;
  readonly limitMs: number;
  start(): void;
  attachVideo(file: File): void;
  stop(): void;
  cancel(): void;
  discard(): void;
  remove(): void;
  takePendingFocus(): boolean;
  dialogGone(): void;
  toInput(): Promise<OkBugReportRecordingInput | null>;
}

export function useScreenRecording({
  active,
  limits,
  logInput,
  capturePerformance,
}: {
  active: boolean;
  limits: () => ScreenRecordingLimits;
  logInput?: ScreenRecordingOptions['logInput'];
  capturePerformance?: ScreenRecordingOptions['capturePerformance'];
}): ScreenRecordingControl {
  const [state, setState] = useState<ScreenRecordingState>(IDLE);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [limitMs, setLimitMs] = useState(MAX_BUG_REPORT_RECORDING_MS);
  const sessionRef = useRef<ScreenRecordingSession | null>(null);
  const preparingRef = useRef<AbortController | null>(null);
  const runRef = useRef(0);
  const previewUrlRef = useRef<string | null>(null);
  const pendingFocusRef = useRef(false);
  const dialogExitRef = useRef<{ resolve(): void; reject(reason: Error): void } | null>(null);

  function settleDialogExit(outcome: 'gone' | 'abandoned') {
    const exit = dialogExitRef.current;
    if (exit === null) return;
    dialogExitRef.current = null;
    if (outcome === 'abandoned') {
      exit.reject(new Error('screen recording abandoned before the dialog closed'));
      return;
    }
    setTimeout(() => exit.resolve(), 250);
    requestAnimationFrame(() => requestAnimationFrame(() => exit.resolve()));
  }

  function hideDialogBeforeStart(run: number) {
    return new Promise<void>((resolve, reject) => {
      if (runRef.current !== run) {
        reject(new Error('screen recording abandoned before the dialog closed'));
        return;
      }
      const limit = setTimeout(() => settleDialogExit('gone'), DIALOG_EXIT_LIMIT_MS);
      dialogExitRef.current = {
        resolve() {
          clearTimeout(limit);
          resolve();
        },
        reject(reason) {
          clearTimeout(limit);
          reject(reason);
        },
      };
      setState((current) => ({ ...current, activity: 'starting' }));
    });
  }

  function releasePreview() {
    if (previewUrlRef.current === null) return;
    URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = null;
  }

  function abandonCapture() {
    runRef.current += 1;
    settleDialogExit('abandoned');
    sessionRef.current?.cancel();
    sessionRef.current = null;
    preparingRef.current?.abort();
    preparingRef.current = null;
  }

  function discard() {
    abandonCapture();
    releasePreview();
    pendingFocusRef.current = false;
    setState((current) => (current === IDLE ? current : IDLE));
  }

  function settle(error: RecordingError | null) {
    pendingFocusRef.current = true;
    setState((current) => ({ ...current, activity: 'idle', error }));
  }

  function accept(recording: ScreenRecording, limitMs: number, source: RecordingSource) {
    releasePreview();
    const previewUrl = URL.createObjectURL(recording.blob);
    previewUrlRef.current = previewUrl;
    pendingFocusRef.current = true;
    setState({
      activity: 'idle',
      accepted: { recording, previewUrl, limitMs, source },
      error: null,
    });
  }

  function finish(run: number, session: ScreenRecordingSession, limitMs: number) {
    void session.done.then((outcome) => {
      if (runRef.current !== run) return;
      sessionRef.current = null;
      if (outcome.status === 'finished') {
        accept(outcome.recording, limitMs, 'screen');
        return;
      }
      settle(outcome.status === 'failed' ? { kind: 'screen', reason: outcome.reason } : null);
    });
  }

  function attachVideo(file: File) {
    if (state.activity !== 'idle') return;
    abandonCapture();
    const run = runRef.current;
    const controller = new AbortController();
    preparingRef.current = controller;
    setElapsedSeconds(0);
    setState((current) => ({ ...current, activity: 'preparing', error: null }));
    const take = limits();
    setLimitMs(take.maxMs);
    const limitsInForce = { maxMs: take.maxMs, maxBytes: take.maxBytes };
    const describe = { type: file.type, size: file.size, ...limitsInForce };
    prepareVideoFile(file, {
      maxMs: take.maxMs,
      maxBytes: take.maxBytes,
      videoBitsPerSecond: take.videoBitsPerSecond,
      headroomBytes: take.headroomBytes,
      mimeTypes: BUG_REPORT_RECORDING_MIME_PREFERENCE,
      signal: controller.signal,
      onProgress: ({ elapsedMs, totalMs }) => {
        if (runRef.current !== run) return;
        setElapsedSeconds(Math.floor(elapsedMs / 1000));
        setLimitMs(totalMs);
      },
    }).then(
      (outcome) => {
        if (runRef.current !== run) return;
        preparingRef.current = null;
        if (outcome.status === 'finished') {
          accept(outcome.recording, take.maxMs, 'file');
          return;
        }
        if (outcome.status === 'failed') {
          console.warn('[bug-report] the attached video could not be prepared', {
            reason: outcome.reason,
            ...describe,
          });
          settle({ kind: 'video', reason: outcome.reason });
          return;
        }
        settle(null);
      },
      (error: unknown) => {
        console.warn('[bug-report] preparing the attached video threw', { error, ...describe });
        if (runRef.current !== run) return;
        preparingRef.current = null;
        settle({ kind: 'video', reason: 'encode-failed' });
      },
    );
  }

  function start() {
    if (state.activity !== 'idle') return;
    abandonCapture();
    const run = runRef.current;
    setElapsedSeconds(0);
    setState((current) => ({ ...current, activity: 'requesting', error: null }));
    const take = limits();
    setLimitMs(take.maxMs);
    startScreenRecording({
      ...SCREEN_RECORDING_CAPTURE,
      ...take,
      mimeTypes: BUG_REPORT_RECORDING_MIME_PREFERENCE,
      ...(logInput === undefined ? {} : { logInput }),
      ...(capturePerformance === undefined ? {} : { capturePerformance }),
      beforeStart: () => hideDialogBeforeStart(run),
      onProgress: ({ elapsedMs }) => {
        if (runRef.current === run) setElapsedSeconds(Math.floor(elapsedMs / 1000));
      },
    })
      .then((started) => {
        if (runRef.current !== run) {
          if (started.status === 'recording') started.session.cancel();
          return;
        }
        if (started.status === 'recording') {
          sessionRef.current = started.session;
          setState((current) => ({ ...current, activity: 'recording' }));
          finish(run, started.session, take.maxMs);
          return;
        }
        settle(started.status === 'failed' ? { kind: 'screen', reason: started.reason } : null);
      })
      .catch(() => {
        if (runRef.current === run) settle({ kind: 'screen', reason: 'capture-failed' });
      });
  }

  const discardWhenInactive = useEffectEvent((isActive: boolean) => {
    if (!isActive) discard();
  });

  useEffect(() => {
    discardWhenInactive(active);
  }, [active]);

  useEffect(
    () => () => {
      runRef.current += 1;
      dialogExitRef.current?.reject(
        new Error('screen recording abandoned before the dialog closed'),
      );
      dialogExitRef.current = null;
      sessionRef.current?.cancel();
      sessionRef.current = null;
      preparingRef.current?.abort();
      preparingRef.current = null;
      if (previewUrlRef.current !== null) URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    },
    [],
  );

  return {
    supported: canRecordScreen(),
    state,
    elapsedMs: elapsedSeconds * 1000,
    limitMs,
    start,
    attachVideo,
    stop() {
      sessionRef.current?.stop();
    },
    cancel() {
      sessionRef.current?.cancel();
      if (preparingRef.current !== null) {
        abandonCapture();
        settle(null);
      }
    },
    discard,
    remove() {
      discard();
      pendingFocusRef.current = true;
    },
    dialogGone() {
      settleDialogExit('gone');
    },
    takePendingFocus() {
      const pending = pendingFocusRef.current;
      pendingFocusRef.current = false;
      return pending;
    },
    async toInput() {
      if (state.accepted === null) return null;
      const { recording } = state.accepted;
      return {
        contentType: recording.contentType,
        bytes: new Uint8Array(await recording.blob.arrayBuffer()),
      };
    },
  };
}

function recordingErrorId(hintId: string): string {
  return `${hintId}-error`;
}

export function RecordScreenButton({
  capture,
  disabled,
  hintId,
  takeId,
}: {
  capture: ScreenRecordingControl;
  disabled: boolean;
  hintId: string;
  takeId: string;
}) {
  const { state } = capture;
  const requesting = state.activity === 'requesting';
  const continueRef = useRef<HTMLButtonElement>(null);
  const onUnmount = useEffectEvent(() => capture.dialogGone());

  useEffect(() => () => onUnmount(), []);

  useEffect(() => {
    if (capture.takePendingFocus()) continueRef.current?.focus();
  });

  const label =
    state.accepted === null ? <Trans>Record screen</Trans> : <Trans>Record again</Trans>;
  return (
    <ComposerToolButton
      ref={continueRef}
      onClick={() => capture.start()}
      disabled={disabled || requesting}
      describedBy={[
        state.error === null ? null : recordingErrorId(hintId),
        state.accepted === null ? hintId : takeId,
      ]
        .filter((id) => id !== null)
        .join(' ')}
      icon={
        requesting ? (
          <Spinner className="size-4" aria-hidden="true" />
        ) : (
          <VideoIcon className="size-4" aria-hidden="true" />
        )
      }
      label={label}
    />
  );
}

function ComposerToolButton({
  ref,
  onClick,
  disabled,
  describedBy,
  icon,
  label,
}: {
  ref: Ref<HTMLButtonElement>;
  onClick: () => void;
  disabled: boolean;
  describedBy: string;
  icon: ReactNode;
  label: ReactNode;
}) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          render={<span className={cn('inline-flex', disabled && 'cursor-not-allowed')} />}
        >
          <Button
            ref={ref}
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 text-muted-foreground"
            onClick={onClick}
            disabled={disabled}
            aria-describedby={describedBy}
          >
            {icon}
            <span className="sr-only">{label}</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function AttachVideoButton({
  capture,
  disabled,
  hintId,
  takeId,
}: {
  capture: ScreenRecordingControl;
  disabled: boolean;
  hintId: string;
  takeId: string;
}) {
  const { t } = useLingui();
  const { state } = capture;
  const preparing = state.activity === 'preparing';
  const chooseRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (capture.takePendingFocus()) chooseRef.current?.focus();
  });

  useEffect(() => {
    if (preparing) cancelRef.current?.focus();
  }, [preparing]);

  const elapsed = formatRecordingClock(capture.elapsedMs);
  const total = formatRecordingClock(capture.limitMs);
  return (
    <>
      <span role="status" className="sr-only">
        {preparing ? (
          <span>
            <Trans>Preparing the video</Trans>
          </span>
        ) : null}
      </span>
      {preparing ? (
        <div className="flex h-7 items-center gap-1 ps-1.5 text-xs text-muted-foreground">
          <span aria-hidden="true" className="flex items-center gap-2 tabular-nums">
            <Spinner className="size-3.5" aria-hidden="true" />
            <Trans>
              Preparing video {elapsed} / {total}
            </Trans>
          </span>
          <Button
            ref={cancelRef}
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => capture.cancel()}
            aria-label={t`Cancel preparing the video`}
          >
            <Trans>Cancel</Trans>
          </Button>
        </div>
      ) : (
        <>
          <ComposerToolButton
            ref={chooseRef}
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled}
            describedBy={[
              state.error === null ? null : recordingErrorId(hintId),
              state.accepted === null ? hintId : takeId,
            ]
              .filter((id) => id !== null)
              .join(' ')}
            icon={<FileVideoIcon className="size-4" aria-hidden="true" />}
            label={
              state.accepted === null ? (
                <Trans>Attach a video</Trans>
              ) : (
                <Trans>Choose another video</Trans>
              )
            }
          />
          <Input
            ref={fileInputRef}
            type="file"
            accept="video/*"
            className="hidden"
            aria-label={t`Choose a video`}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file !== undefined) capture.attachVideo(file);
            }}
          />
        </>
      )}
    </>
  );
}

function VideoFailureMessage({ reason }: { reason: VideoFileFailure }) {
  switch (reason) {
    case 'unsupported':
      return <Trans>This browser can't prepare videos for a report.</Trans>;
    case 'unreadable':
      return <Trans>This video can't be played in this browser. Try an MP4 or WebM video.</Trans>;
    case 'timed-out':
      return <Trans>This video took too long to open. Try again.</Trans>;
    case 'playback-blocked':
      return (
        <Trans>
          The browser wouldn't play the video to prepare it. If Low Power Mode is on, turn it off
          and try again.
        </Trans>
      );
    case 'stalled':
    case 'too-large':
    case 'empty':
    case 'encode-failed':
      return <Trans>Couldn't prepare the video. Try again.</Trans>;
  }
}

export function ScreenRecordingStatus({
  capture,
  hintId,
}: {
  capture: ScreenRecordingControl;
  hintId: string;
}) {
  const { error } = capture.state;
  if (error === null) return null;
  return (
    <p id={recordingErrorId(hintId)} role="alert" className="text-xs text-destructive">
      {error.kind === 'video' ? (
        <VideoFailureMessage reason={error.reason} />
      ) : error.reason === 'system-denied' ? (
        <span>
          <Trans>Screen recording is blocked in your system settings.</Trans>
        </span>
      ) : (
        <span>
          <Trans>Couldn't record the screen. Try again.</Trans>
        </span>
      )}
    </p>
  );
}

export function ScreenRecordingAttachment({
  capture,
  disabled,
  takeId,
}: {
  capture: ScreenRecordingControl;
  disabled: boolean;
  takeId: string;
}) {
  const { t } = useLingui();
  const { accepted } = capture.state;
  if (accepted === null) return null;
  const { recording } = accepted;
  const limit = formatRecordingClock(accepted.limitMs);
  const file = accepted.source === 'file';
  return (
    <AttachmentTile
      data-attachment="screen-recording"
      media={
        <video
          src={accepted.previewUrl}
          muted
          playsInline
          preload="metadata"
          className="size-full object-contain"
        />
      }
      title={file ? <Trans>Video</Trans> : <Trans>Screen recording</Trans>}
      description={
        <span id={takeId}>
          {formatRecordingClock(recording.durationMs)} · {formatBundleSize(recording.blob.size)}
          {recording.endReason === 'time-limit' && (
            <span className="block whitespace-normal">
              {file ? (
                <Trans>Cut to {limit}.</Trans>
              ) : accepted.limitMs >= MAX_BUG_REPORT_RECORDING_MS ? (
                <Trans>Stopped at the one-minute limit.</Trans>
              ) : (
                <Trans>Stopped at the time limit.</Trans>
              )}
            </span>
          )}
          {recording.endReason === 'size-limit' && (
            <span className="block whitespace-normal">
              {file ? <Trans>Cut to fit.</Trans> : <Trans>Stopped at the size limit.</Trans>}
            </span>
          )}
          {recording.endReason === 'incomplete' && (
            <span className="block whitespace-normal">
              <Trans>Ends early.</Trans>
            </span>
          )}
        </span>
      }
      previewLabel={file ? t`Enlarge video` : t`Enlarge screen recording`}
      preview={
        <DialogContent className="sm:max-w-5xl">
          <DialogHeader
            // oxlint-disable-next-line ok/no-physical-direction-utility -- Matches the shared dialog close button's physical right-2 position, including RTL.
            className="pr-6"
          >
            <DialogTitle>
              {file ? <Trans>Video preview</Trans> : <Trans>Screen recording preview</Trans>}
            </DialogTitle>
            <DialogDescription>
              {file ? (
                <Trans>Not redacted. Check the video before sharing.</Trans>
              ) : (
                <Trans>Not redacted. Check the recording before sharing.</Trans>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <video
              src={accepted.previewUrl}
              muted
              controls
              playsInline
              aria-label={file ? t`Video` : t`Screen recording`}
              className="max-h-[70dvh] w-full object-contain"
            />
          </DialogBody>
        </DialogContent>
      }
      removeLabel={file ? t`Remove video` : t`Remove screen recording`}
      onRemove={() => capture.remove()}
      focusAfterRemove="owner"
      disabled={
        disabled ||
        capture.state.activity === 'requesting' ||
        capture.state.activity === 'preparing'
      }
    />
  );
}

export function ScreenRecordingPill({
  elapsedMs,
  limitMs,
  onStop,
  onCancel,
}: {
  elapsedMs: number;
  limitMs: number;
  onStop: () => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const stopRef = useRef<HTMLButtonElement>(null);
  const elapsed = formatRecordingClock(elapsedMs);
  const limit = formatRecordingClock(limitMs);

  useEffect(() => {
    stopRef.current?.focus();
  }, []);

  return createPortal(
    <div
      role="status"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onCancel();
      }}
      className="fixed inset-x-0 bottom-4 z-50 mx-auto flex w-fit items-center gap-2 rounded-full border bg-popover py-1 ps-3 pe-1 text-xs text-popover-foreground shadow-md"
    >
      <span
        aria-hidden="true"
        className="size-2 shrink-0 rounded-full bg-destructive motion-safe:animate-pulse"
      />
      <span className="sr-only">
        <Trans>Recording the screen</Trans>
      </span>
      <span aria-hidden="true" className="tabular-nums">
        <Trans>
          Recording {elapsed} / {limit}
        </Trans>
      </span>
      <Button
        ref={stopRef}
        variant="secondary"
        size="xs"
        className="rounded-full"
        onClick={onStop}
        aria-label={t`Stop recording`}
      >
        <Trans>Stop</Trans>
      </Button>
      <Button
        variant="ghost"
        size="xs"
        className="rounded-full"
        onClick={onCancel}
        aria-label={t`Cancel recording`}
      >
        <Trans>Cancel</Trans>
      </Button>
    </div>,
    document.body,
  );
}
