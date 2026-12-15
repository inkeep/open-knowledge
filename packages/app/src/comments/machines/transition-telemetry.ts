import {
  CLOUD_COMMENTS_TRACE_EVENT,
  type CloudCommentsTraceDetail,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { type Attributes, type Context, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import {
  type Transition,
  type TransitionTracker,
  trackTransitions,
} from '@/lib/machines/transition-tracker';

const TRACER_NAME = 'openknowledge-app';
const LONG_FRAME_WATCH_MS = 10_000;
const LONG_FRAME_BUDGET = 30;
const COMMENTS_TRACE_SPAN_LIMIT = 2_000;

export const COMMENTS_MACHINE_NAMES = [
  'availability',
  'panel_readiness',
  'principal',
  'list_liveness',
  'thread_list',
  'saved_passage',
  'anchor_status',
  'outbox_record',
  'outbox_scheduler',
  'composer',
  'card_action',
  'card_controls',
  'thread_change',
  'thread_selection',
  'composer_session',
] as const;

export type CommentsMachineName = (typeof COMMENTS_MACHINE_NAMES)[number];

export type TrackedLabel<State extends string> = State | 'opened' | 'closed';

export type CommentsTransition<State extends string, Trigger extends string> = Transition<
  TrackedLabel<State>,
  Trigger
>;

interface CommentsTrace {
  readonly parent: Context;
  spans: number;
}

interface LongFrameWatch {
  readonly observer: PerformanceObserver;
  until: number;
  left: number;
  armedBy: CommentsMachineName;
}

// precedent #project-scope-as-one-unit app-wide: one comments trace per page, named in that page's bug reports
let sessionTrace: CommentsTrace | null = null;
// precedent #project-scope-as-one-unit app-wide: one long-frame observer per page
let longFrames: LongFrameWatch | null = null;
// precedent #project-scope-as-one-unit app-wide: the page's long-frame budget is spent until this time
let longFramesSpentUntil = 0;

function openCommentsTrace(): CommentsTrace | null {
  if (sessionTrace && sessionTrace.spans < COMMENTS_TRACE_SPAN_LIMIT) return sessionTrace;
  sessionTrace = null;
  const root = trace.getTracer(TRACER_NAME).startSpan('ok.comments.session', {}, ROOT_CONTEXT);
  const recording = root.isRecording();
  root.end();
  if (!recording) return null;
  sessionTrace = { parent: trace.setSpan(ROOT_CONTEXT, root), spans: 1 };
  return sessionTrace;
}

function forgetCommentsTrace(): void {
  sessionTrace = null;
  stopLongFrames();
}

function announceTrace(session: CommentsTrace): void {
  if (typeof window === 'undefined') return;
  const traceId = trace.getSpanContext(session.parent)?.traceId;
  if (!traceId) return;
  const detail: CloudCommentsTraceDetail = { traceId };
  window.dispatchEvent(new CustomEvent(CLOUD_COMMENTS_TRACE_EVENT, { detail }));
}

function emitCommentsSpan(
  name: string,
  attributes: Attributes,
  times?: { readonly startTime: number; readonly endTime: number },
): boolean {
  try {
    const session = openCommentsTrace();
    const span = trace
      .getTracer(TRACER_NAME)
      .startSpan(
        name,
        { attributes, startTime: times?.startTime },
        session?.parent ?? ROOT_CONTEXT,
      );
    const recorded = span.isRecording();
    span.end(times?.endTime);
    if (!session || !recorded) {
      forgetCommentsTrace();
      return false;
    }
    session.spans += 1;
    announceTrace(session);
    return true;
  } catch (err) {
    console.warn(
      '[comments-telemetry] span emit failed:',
      err instanceof Error ? err : String(err),
    );
    return false;
  }
}

function longFrameType(): 'long-animation-frame' | 'longtask' | null {
  if (typeof PerformanceObserver === 'undefined') return null;
  const supported = PerformanceObserver.supportedEntryTypes ?? [];
  if (supported.includes('long-animation-frame')) return 'long-animation-frame';
  if (supported.includes('longtask')) return 'longtask';
  return null;
}

interface FrameScript {
  readonly duration: number;
  readonly invokerType?: string;
  readonly sourceFunctionName?: string;
  readonly forcedStyleAndLayoutDuration?: number;
}

function frameAttributes(entry: PerformanceEntry, armedBy: CommentsMachineName): Attributes {
  const frame = entry as PerformanceEntry & {
    readonly blockingDuration?: number;
    readonly scripts?: readonly FrameScript[];
  };
  const scripts = frame.scripts ?? [];
  const longest = scripts.reduce<FrameScript | null>(
    (top, script) => (top === null || script.duration > top.duration ? script : top),
    null,
  );
  return {
    armedBy,
    entryType: entry.entryType,
    durationMs: Math.round(entry.duration),
    blockingMs: Math.round(frame.blockingDuration ?? Math.max(0, entry.duration - 50)),
    layoutMs: Math.round(
      scripts.reduce((sum, script) => sum + (script.forcedStyleAndLayoutDuration ?? 0), 0),
    ),
    ...(longest
      ? {
          'script.durationMs': Math.round(longest.duration),
          'script.invokerType': longest.invokerType ?? '',
          'script.function': longest.sourceFunctionName ?? '',
        }
      : {}),
  };
}

function stopLongFrames(): void {
  longFrames?.observer.disconnect();
  longFrames = null;
}

function watchLongFrames(armedBy: CommentsMachineName): void {
  const now = performance.now();
  if (longFrames && now <= longFrames.until) {
    longFrames.until = now + LONG_FRAME_WATCH_MS;
    longFrames.armedBy = armedBy;
    return;
  }
  stopLongFrames();
  if (now < longFramesSpentUntil) return;
  const type = longFrameType();
  if (type === null) return;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const watch = longFrames;
      if (!watch) return;
      if (entry.startTime > watch.until) {
        stopLongFrames();
        return;
      }
      emitCommentsSpan('ok.comments.long_frame', frameAttributes(entry, watch.armedBy), {
        startTime: entry.startTime,
        endTime: entry.startTime + entry.duration,
      });
      watch.left -= 1;
      if (watch.left === 0) {
        longFramesSpentUntil = watch.until;
        stopLongFrames();
        return;
      }
    }
  });
  longFrames = { observer, until: now + LONG_FRAME_WATCH_MS, left: LONG_FRAME_BUDGET, armedBy };
  try {
    observer.observe({ type, buffered: false });
  } catch (err) {
    stopLongFrames();
    console.warn(
      '[comments-telemetry] long-frame watch failed:',
      err instanceof Error ? err : String(err),
    );
  }
}

export function recordCommentsTransition<State extends string, Trigger extends string>(
  machine: CommentsMachineName,
  transition: CommentsTransition<State, Trigger>,
): void {
  if (emitCommentsSpan(`ok.comments.${machine}.transition`, { ...transition })) {
    watchLongFrames(machine);
  }
}

export type CommentsTransitionTracker<
  State extends string,
  Trigger extends string,
> = TransitionTracker<TrackedLabel<State>, Trigger, string>;

export function trackCommentsTransitions<State extends string, Trigger extends string>(
  machine: CommentsMachineName,
  initial: TrackedLabel<State> = 'opened',
  now: () => number = () => performance.now(),
): CommentsTransitionTracker<State, Trigger> {
  return trackTransitions<TrackedLabel<State>, Trigger, string>(
    {
      transition: (transition) => recordCommentsTransition<State, Trigger>(machine, transition),
      refusal: () => {},
    },
    initial,
    now,
  );
}
