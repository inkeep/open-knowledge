import {
  type CloudConvertPreviewFailureReason,
  type CloudConvertReadyPreview,
  isConvertStageTerminal,
} from '@/lib/cloud-convert';
import type {
  CloudConvertStage,
  CloudConvertStartResult,
  CloudConvertStatus,
} from '@/lib/desktop-bridge-types';

export type AddToCloudPreview =
  | { readonly kind: 'loading'; readonly previous: CloudConvertReadyPreview | null }
  | { readonly kind: 'signing-in' }
  | { readonly kind: 'failed'; readonly reason: CloudConvertPreviewFailureReason }
  | { readonly kind: 'ready'; readonly preview: CloudConvertReadyPreview };

export interface PreviewRequest {
  readonly seq: number;
  readonly interactive: boolean;
}

export type StartFailure = Extract<CloudConvertStartResult, { ok: false }>['reason'] | 'unexpected';

export type SetupStep = 'destination' | 'review';

export type AddToCloudStart =
  | { readonly kind: 'idle' }
  | { readonly kind: 'starting' }
  | { readonly kind: 'refused'; readonly reason: StartFailure };

export type AddToCloudStop =
  | { readonly kind: 'idle'; readonly failed: boolean }
  | { readonly kind: 'confirming'; readonly failed: boolean }
  | { readonly kind: 'stopping' };

export type AddToCloudHandoff =
  | { readonly kind: 'idle' }
  | { readonly kind: 'resuming' }
  | { readonly kind: 'failed' };

export type AddToCloudSetup = {
  readonly kind: 'setup';
  readonly step: SetupStep;
  readonly preview: AddToCloudPreview;
  readonly request: PreviewRequest;
  readonly start: AddToCloudStart;
  readonly dismissOnClose: boolean;
  readonly leftAttemptId: string | null;
};

export type AddToCloudRun = {
  readonly kind: 'running';
  readonly status: CloudConvertStatus | null;
  readonly dismissOnClose: boolean;
  readonly stop: AddToCloudStop;
  readonly handoff: AddToCloudHandoff;
  readonly lastPreview: CloudConvertReadyPreview | null;
};

export type AddToCloudState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'checking-run' }
  | AddToCloudSetup
  | AddToCloudRun;

export type AddToCloudEvent =
  | { readonly kind: 'opened' }
  | { readonly kind: 'run-found'; readonly status: CloudConvertStatus }
  | { readonly kind: 'no-run-found' }
  | { readonly kind: 'preview-requested'; readonly interactive: boolean }
  | { readonly kind: 'editing-resumed' }
  | {
      readonly kind: 'preview-loaded';
      readonly seq: number;
      readonly preview: CloudConvertReadyPreview;
    }
  | {
      readonly kind: 'preview-failed';
      readonly seq: number;
      readonly reason: CloudConvertPreviewFailureReason;
    }
  | { readonly kind: 'review-chosen' }
  | { readonly kind: 'back-chosen' }
  | { readonly kind: 'start-chosen' }
  | { readonly kind: 'start-accepted' }
  | { readonly kind: 'start-refused'; readonly reason: StartFailure }
  | { readonly kind: 'status-read'; readonly status: CloudConvertStatus }
  | { readonly kind: 'stop-chosen' }
  | { readonly kind: 'stop-dismissed' }
  | { readonly kind: 'stop-confirmed' }
  | { readonly kind: 'stop-sent' }
  | { readonly kind: 'stop-failed' }
  | { readonly kind: 'resume-chosen' }
  | { readonly kind: 'resume-sent' }
  | { readonly kind: 'resume-failed' }
  | { readonly kind: 'retry-chosen' }
  | { readonly kind: 'closed' };

export const IDLE_ADD_TO_CLOUD: AddToCloudState = { kind: 'idle' };

const DISMISS_STAGES: ReadonlySet<CloudConvertStage> = new Set([
  'needs-attention',
  'failed',
  'stopped',
]);

const RETRY_STAGES: ReadonlySet<CloudConvertStage> = DISMISS_STAGES;

export function previewOf(preview: AddToCloudPreview): CloudConvertReadyPreview | null {
  if (preview.kind === 'ready') return preview.preview;
  if (preview.kind === 'loading') return preview.previous;
  return null;
}

export function isPreviewBusy(preview: AddToCloudPreview): boolean {
  return preview.kind === 'loading' || preview.kind === 'signing-in';
}

export function isHandoffPending(status: CloudConvertStatus | null): boolean {
  return status?.canResume === true;
}

export function dismissesOnClose(state: AddToCloudState): boolean {
  return (state.kind === 'setup' || state.kind === 'running') && state.dismissOnClose;
}

export function isRunActive(state: AddToCloudState): boolean {
  return (
    state.kind === 'running' &&
    (state.status === null || !isConvertStageTerminal(state.status.stage))
  );
}

export function canStart(setup: AddToCloudSetup): boolean {
  return (
    setup.step === 'review' && setup.preview.kind === 'ready' && setup.start.kind !== 'starting'
  );
}

export function canResume(run: AddToCloudRun): boolean {
  return isHandoffPending(run.status) && run.handoff.kind !== 'resuming';
}

export function showsFolderStage(preview: CloudConvertReadyPreview | null): boolean {
  return preview === null || preview.projectKind === 'folder';
}

function requested(
  previous: CloudConvertReadyPreview | null,
  request: PreviewRequest,
): AddToCloudPreview {
  return request.interactive ? { kind: 'signing-in' } : { kind: 'loading', previous };
}

function setupFrom(
  previous: CloudConvertReadyPreview | null,
  dismissOnClose: boolean,
  leftAttemptId: string | null,
): AddToCloudSetup {
  const request: PreviewRequest = { seq: 1, interactive: false };
  return {
    kind: 'setup',
    step: 'destination',
    preview: requested(previous, request),
    request,
    start: { kind: 'idle' },
    dismissOnClose,
    leftAttemptId,
  };
}

function askAgain(setup: AddToCloudSetup, interactive: boolean): AddToCloudSetup {
  const request: PreviewRequest = { seq: setup.request.seq + 1, interactive };
  return { ...setup, request, preview: requested(previewOf(setup.preview), request) };
}

function runFrom(
  status: CloudConvertStatus | null,
  lastPreview: CloudConvertReadyPreview | null,
): AddToCloudRun {
  return {
    kind: 'running',
    status,
    dismissOnClose: status !== null && DISMISS_STAGES.has(status.stage),
    stop: { kind: 'idle', failed: false },
    handoff: { kind: 'idle' },
    lastPreview,
  };
}

function refusedStart(setup: AddToCloudSetup, reason: StartFailure): AddToCloudSetup {
  const start: AddToCloudStart = { kind: 'refused', reason };
  switch (reason) {
    case 'blocked':
      return { ...askAgain(setup, false), start };
    case 'sign-in-required':
      return {
        ...setup,
        step: 'destination',
        preview: { kind: 'failed', reason: 'sign-in-required' },
        start,
      };
    case 'invalid':
      return { ...setup, step: 'destination', start };
    case 'busy':
    case 'not-local-project':
    case 'unexpected':
      return { ...setup, start };
    default:
      return reason satisfies never;
  }
}

function transitionSetup(setup: AddToCloudSetup, event: AddToCloudEvent): AddToCloudState {
  switch (event.kind) {
    case 'run-found':
      return event.status.attemptId === setup.leftAttemptId
        ? setup
        : runFrom(event.status, previewOf(setup.preview));
    case 'preview-requested':
      return askAgain(setup, event.interactive);
    case 'editing-resumed':
      return setup.preview.kind === 'loading' ||
        (setup.preview.kind === 'failed' && setup.preview.reason === 'held-by-open')
        ? askAgain(setup, false)
        : setup;
    case 'preview-loaded':
      return event.seq === setup.request.seq
        ? { ...setup, preview: { kind: 'ready', preview: event.preview } }
        : setup;
    case 'preview-failed':
      return event.seq === setup.request.seq
        ? { ...setup, step: 'destination', preview: { kind: 'failed', reason: event.reason } }
        : setup;
    case 'review-chosen':
      return setup.step === 'destination' && setup.preview.kind === 'ready'
        ? { ...setup, step: 'review', start: { kind: 'idle' } }
        : setup;
    case 'back-chosen':
      return setup.step === 'review' && setup.start.kind !== 'starting'
        ? { ...setup, step: 'destination' }
        : setup;
    case 'start-chosen':
      return canStart(setup) ? { ...setup, start: { kind: 'starting' } } : setup;
    case 'start-accepted':
      return setup.start.kind === 'starting' ? runFrom(null, previewOf(setup.preview)) : setup;
    case 'start-refused':
      return setup.start.kind === 'starting' ? refusedStart(setup, event.reason) : setup;
    case 'closed':
      return setup.dismissOnClose ? { ...setup, dismissOnClose: false } : setup;
    default:
      return setup;
  }
}

function stopAfterRead(stop: AddToCloudStop, status: CloudConvertStatus): AddToCloudStop {
  return stop.kind === 'confirming' && !status.canStop
    ? { kind: 'idle', failed: stop.failed }
    : stop;
}

function transitionRun(run: AddToCloudRun, event: AddToCloudEvent): AddToCloudState {
  switch (event.kind) {
    case 'status-read':
      return {
        ...run,
        status: event.status,
        dismissOnClose: run.dismissOnClose || DISMISS_STAGES.has(event.status.stage),
        stop: stopAfterRead(run.stop, event.status),
      };
    case 'stop-chosen':
      return run.status?.canStop === true && run.stop.kind === 'idle'
        ? { ...run, stop: { kind: 'confirming', failed: false } }
        : run;
    case 'stop-dismissed':
      return run.stop.kind === 'confirming'
        ? { ...run, stop: { kind: 'idle', failed: run.stop.failed } }
        : run;
    case 'stop-confirmed':
      return run.stop.kind === 'confirming' ? { ...run, stop: { kind: 'stopping' } } : run;
    case 'stop-sent':
      return run.stop.kind === 'stopping' ? { ...run, stop: { kind: 'idle', failed: false } } : run;
    case 'stop-failed':
      if (run.stop.kind !== 'stopping') return run;
      return {
        ...run,
        stop: { kind: run.status?.canStop === true ? 'confirming' : 'idle', failed: true },
      };
    case 'resume-chosen':
      return canResume(run) ? { ...run, handoff: { kind: 'resuming' } } : run;
    case 'resume-sent':
      return run.handoff.kind === 'resuming'
        ? { ...runFrom(null, run.lastPreview), stop: run.stop }
        : run;
    case 'resume-failed':
      return run.handoff.kind === 'resuming' ? { ...run, handoff: { kind: 'failed' } } : run;
    case 'retry-chosen':
      if (run.status === null || !RETRY_STAGES.has(run.status.stage)) return run;
      return setupFrom(
        run.lastPreview,
        run.dismissOnClose,
        run.status.stage === 'needs-attention' ? null : run.status.attemptId,
      );
    case 'closed':
      return run.dismissOnClose ? { ...run, dismissOnClose: false } : run;
    default:
      return run;
  }
}

export function transitionAddToCloud(
  state: AddToCloudState,
  event: AddToCloudEvent,
): AddToCloudState {
  if (event.kind === 'opened') return { kind: 'checking-run' };
  switch (state.kind) {
    case 'idle':
      return state;
    case 'checking-run':
      if (event.kind === 'run-found') return runFrom(event.status, null);
      if (event.kind === 'no-run-found') return setupFrom(null, false, null);
      return state;
    case 'setup':
      return transitionSetup(state, event);
    case 'running':
      return transitionRun(state, event);
    default:
      return state satisfies never;
  }
}

export type AddToCloudStateLabel =
  | 'idle'
  | 'checking-run'
  | SetupStep
  | 'starting'
  | 'waiting-for-status'
  | CloudConvertStage;

export function addToCloudStateLabel(state: AddToCloudState): AddToCloudStateLabel {
  switch (state.kind) {
    case 'idle':
    case 'checking-run':
      return state.kind;
    case 'setup':
      return state.start.kind === 'starting' ? 'starting' : state.step;
    case 'running':
      return state.status === null ? 'waiting-for-status' : state.status.stage;
    default:
      return state satisfies never;
  }
}
