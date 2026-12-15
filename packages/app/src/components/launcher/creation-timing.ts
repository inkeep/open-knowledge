import { type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import { shellBrainPath } from '@/cloud-web/shell-paths';
import { getBrainScope } from '@/lib/brain-scope';
import { flushFrontendTelemetry } from '@/telemetry';
import type { CreateBrainResult } from './web-launcher-data';

export const CREATE_TO_EDITABLE_SPAN = 'ok.brain.create_to_editable';
export const CREATE_TO_EDITABLE_LIMIT_MS = 5 * 60_000;

const TRACER_NAME = 'openknowledge-app';

export type CreationTimingPath = 'waited-for-ready' | 'pending-editor';
export type CreationTimingFailure = Extract<CreateBrainResult, { ok: false }>['reason'];
export type CreationAbandonReason =
  | 'cancelled-before-answer'
  | 'closed-during-setup'
  | 'superseded'
  | 'no-focus-limit'
  | 'page-unload';

type CreationEnding =
  | { readonly outcome: 'editable' }
  | { readonly outcome: 'failed'; readonly failure: CreationTimingFailure }
  | { readonly outcome: 'abandoned'; readonly reason: CreationAbandonReason };

export interface CreationTiming {
  readonly accepted: () => void;
  readonly awaitEditable: (brain: {
    readonly workspaceAlias: string;
    readonly alias: string;
  }) => void;
  readonly failed: (failure: CreationTimingFailure) => void;
  readonly abandoned: () => void;
  readonly waitsForReady: () => void;
}

interface OpenTiming {
  readonly span: Span;
  readonly limit: ReturnType<typeof setTimeout>;
  accepted: boolean;
  awaitedPath: string | null;
}

// precedent #project-scope-as-one-unit app-wide: the creation being timed outlives the switch into the Brain it created.
let open: OpenTiming | null = null;

function finish(timing: OpenTiming, ending: CreationEnding): void {
  if (open !== timing) return;
  open = null;
  clearTimeout(timing.limit);
  try {
    timing.span.setAttribute('ok.brain.create.outcome', ending.outcome);
    if (ending.outcome === 'failed') {
      timing.span.setAttribute('ok.brain.create.failure', ending.failure);
      timing.span.setStatus({ code: SpanStatusCode.ERROR });
    }
    if (ending.outcome === 'abandoned')
      timing.span.setAttribute('ok.brain.create.abandon_reason', ending.reason);
    timing.span.end();
  } catch (error) {
    console.warn('[creation-timing] span end failed', error);
  }
}

export function beginCreationTiming(path: CreationTimingPath): CreationTiming {
  if (open !== null) finish(open, { outcome: 'abandoned', reason: 'superseded' });
  const submittedAt = Date.now();
  const span = trace.getTracer(TRACER_NAME).startSpan(CREATE_TO_EDITABLE_SPAN, {
    startTime: submittedAt,
    attributes: { 'ok.brain.create.path': path },
  });
  const timing: OpenTiming = {
    span,
    limit: setTimeout(
      () => finish(timing, { outcome: 'abandoned', reason: 'no-focus-limit' }),
      CREATE_TO_EDITABLE_LIMIT_MS,
    ),
    accepted: false,
    awaitedPath: null,
  };
  open = timing;
  return {
    accepted: () => {
      if (open !== timing) return;
      const acceptedAt = Date.now();
      timing.accepted = true;
      span.setAttribute('ok.brain.create.request_ms', acceptedAt - submittedAt);
      span.addEvent('ok.brain.create.accepted', acceptedAt);
    },
    awaitEditable: ({ workspaceAlias, alias }) => {
      if (open !== timing) return;
      const readyAt = Date.now();
      span.setAttribute('ok.brain.create.ready_ms', readyAt - submittedAt);
      span.addEvent('ok.brain.create.ready', readyAt);
      timing.awaitedPath = shellBrainPath(workspaceAlias, alias);
    },
    failed: (failure) => finish(timing, { outcome: 'failed', failure }),
    waitsForReady: () => {
      if (open === timing) span.setAttribute('ok.brain.create.path', 'waited-for-ready');
    },
    abandoned: () => {
      if (timing.awaitedPath !== null) return;
      finish(timing, {
        outcome: 'abandoned',
        reason: timing.accepted ? 'closed-during-setup' : 'cancelled-before-answer',
      });
    },
  };
}

export function noteWritableEditorFocused(): void {
  if (open === null || open.awaitedPath === null) return;
  if (getBrainScope().brainPath === open.awaitedPath) finish(open, { outcome: 'editable' });
}

export function endCreationTimingOnPageHide(): void {
  if (open === null) return;
  finish(open, { outcome: 'abandoned', reason: 'page-unload' });
  flushFrontendTelemetry();
}

export function installCreationTimingUnloadHandler(): () => void {
  window.addEventListener('pagehide', endCreationTimingOnPageHide);
  return () => window.removeEventListener('pagehide', endCreationTimingOnPageHide);
}

export function endCreationTimingForTests(): void {
  if (open !== null) finish(open, { outcome: 'abandoned', reason: 'superseded' });
}
