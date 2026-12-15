import { type Context, ROOT_CONTEXT, trace } from '@opentelemetry/api';

const TRACER_NAME = 'openknowledge-app';
const FILE_CONNECTION_TRACE_SPAN_LIMIT = 2_000;

export type FileConnectionMachine = 'lookup' | 'live';

export interface FileConnectionTransition {
  readonly machine: FileConnectionMachine;
  readonly trigger: string;
  readonly from: string;
  readonly to: string;
  readonly cause: string | null;
  readonly durationMs: number;
}

function warnEmitFailed(err: unknown): void {
  console.warn(
    '[file-connection-telemetry] span emit failed:',
    err instanceof Error ? err : String(err),
  );
}

export interface FileConnectionPageTrace {
  parent(): Context;
}

export function openFileConnectionTrace(
  spanLimit = FILE_CONNECTION_TRACE_SPAN_LIMIT,
): FileConnectionPageTrace {
  let page: { readonly context: Context; spans: number } | null = null;
  return {
    parent() {
      if (page !== null && page.spans < spanLimit) {
        page.spans += 1;
        return page.context;
      }
      page = null;
      try {
        const root = trace
          .getTracer(TRACER_NAME)
          .startSpan('ok.cloud.file_connection.page', {}, ROOT_CONTEXT);
        const recording = root.isRecording();
        root.end();
        if (!recording) return ROOT_CONTEXT;
        page = { context: trace.setSpan(ROOT_CONTEXT, root), spans: 1 };
        return page.context;
      } catch (err) {
        warnEmitFailed(err);
        return ROOT_CONTEXT;
      }
    },
  };
}

export function recordFileConnectionTransition(
  transition: FileConnectionTransition,
  page: FileConnectionPageTrace,
): void {
  try {
    trace
      .getTracer(TRACER_NAME)
      .startSpan(
        `ok.cloud.file_connection.${transition.machine}.transition`,
        {
          attributes: {
            trigger: transition.trigger,
            from: transition.from,
            to: transition.to,
            cause: transition.cause ?? 'none',
            durationMs: transition.durationMs,
          },
        },
        page.parent(),
      )
      .end();
  } catch (err) {
    warnEmitFailed(err);
  }
}

export interface FileConnectionTracker<
  Label extends string,
  Trigger extends string,
  Cause extends string,
> {
  enter(to: Label, trigger: Trigger, cause: Cause | null): void;
}

export function trackFileConnection<
  Label extends string,
  Trigger extends string,
  Cause extends string,
>(
  machine: FileConnectionMachine,
  initial: Label,
  page: FileConnectionPageTrace,
  now: () => number = () => performance.now(),
): FileConnectionTracker<Label, Trigger, Cause> {
  let current = initial;
  let since = now();
  return {
    enter(to, trigger, cause) {
      if (to === current) return;
      const at = now();
      recordFileConnectionTransition(
        { machine, trigger, from: current, to, cause, durationMs: Math.round(at - since) },
        page,
      );
      current = to;
      since = at;
    },
  };
}
