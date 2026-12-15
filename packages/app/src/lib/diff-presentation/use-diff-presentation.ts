import type { Node as PMNode } from '@tiptap/pm/model';
import { useEffect, useRef, useState } from 'react';
import { isChunkLoadError } from '../chunk-load-error';
import type { RenderedDiff } from '../rendered-diff/build-rendered-diff';
import { diffSchema } from '../rendered-diff/diff-extensions';
import { FAILURE_POLICY, getRetryReason } from './failure-policy';
import {
  acceptsPreviewInput,
  acceptsRenderedInput,
  type ComparisonInput,
  type DiffJob,
  type DiffMode,
  type DiffReply,
  type DiffStat,
  type FailureDiagnostic,
  type FailureReason,
  failureDiagnostic,
  JOB_DEADLINE_MS,
  MAIN_PREVIEW_SCAN_CEILING,
  type PreparedSourceDiff,
  type RawPreview,
  WORKER_STARTUP_DEADLINE_MS,
  type WorkerMessage,
} from './protocol';
import { prepareRawPreview } from './raw-preview';

export type PresentationBody =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'rendered'; diff: RenderedDiff; stat: DiffStat | null }
  | { status: 'source'; diff: PreparedSourceDiff }
  | ({ status: 'raw' } & RawPreview);

interface Presentation {
  body: PresentationBody;
  effectiveMode: DiffMode;
  fallbackReason: FailureReason | null;
  retryReason: FailureReason | null;
  generation: number;
}

interface Selection extends ComparisonInput {
  attempt: number;
  mode: DiffMode;
}
interface State extends Presentation {
  selection: Selection | null;
}

function invalidContent(doc: PMNode): string | null {
  if (!doc.type.validContent(doc.content)) return doc.type.name;
  let invalid: string | null = null;
  doc.descendants((node, pos) => {
    if (invalid === null && !node.type.validContent(node.content))
      invalid = `${node.type.name} at ${pos}`;
    return invalid === null;
  });
  return invalid;
}

function hydrateRenderedReply(
  reply: Extract<DiffReply, { mode: 'rendered'; ok: true }>,
): RenderedDiff {
  function hydrate(side: 'Before' | 'After', json: typeof reply.beforeDoc) {
    try {
      const doc = diffSchema.nodeFromJSON(json);
      const invalid = invalidContent(doc);
      if (invalid !== null) throw new Error(`${invalid} has invalid content`);
      doc.check();
      return doc;
    } catch (error) {
      throw new Error(
        `${side} document failed schema validation: ${error instanceof Error ? error.message : 'unknown error'}`,
        { cause: error },
      );
    }
  }
  return {
    ok: true,
    beforeDoc: hydrate('Before', reply.beforeDoc),
    afterDoc: hydrate('After', reply.afterDoc),
    changes: reply.changes,
    markChanges: reply.markChanges,
  };
}

function deadlineDiagnostic(
  phase: 'startup' | 'deadline',
  bound: number,
  since: number,
): FailureDiagnostic {
  return {
    phase,
    name: 'MainThreadDeadline',
    message: `${phase === 'startup' ? 'Worker was not ready' : 'Worker did not reply'} after ${Math.round(performance.now() - since)} ms; the main-thread bound is ${bound} ms`,
  };
}

export function useDiffPresentation(
  input: ComparisonInput | null,
  mode: DiffMode,
): Presentation & {
  retry: () => void;
  reportSourceRenderFailure: (diff: PreparedSourceDiff) => void;
} {
  const [attempt, setAttempt] = useState(0);
  function retry() {
    setAttempt((current) => current + 1);
  }
  const identity = input?.identity;
  const before = input?.before;
  const after = input?.after;
  const generation = useRef(0);
  const [state, setState] = useState<State>({
    selection: null,
    body: { status: 'idle' },
    effectiveMode: mode,
    fallbackReason: null,
    retryReason: null,
    generation: 0,
  });
  function reportSourceRenderFailure(diff: PreparedSourceDiff) {
    setState((current) =>
      current.body.status === 'source' && current.body.diff === diff
        ? {
            ...current,
            body: {
              status: 'raw',
              ...prepareRawPreview(
                diff.fileDiff.deletionLines.join(''),
                diff.fileDiff.additionLines.join(''),
                MAIN_PREVIEW_SCAN_CEILING,
              ),
            },
            fallbackReason: 'compute',
            retryReason: getRetryReason('compute', current.fallbackReason),
          }
        : current,
    );
  }

  useEffect(() => {
    const id = ++generation.current;
    if (identity === undefined || before === undefined || after === undefined) {
      setState({
        selection: null,
        body: { status: 'idle' },
        effectiveMode: mode,
        fallbackReason: null,
        retryReason: null,
        generation: id,
      });
      return;
    }
    const selection = { identity, before, after, mode, attempt };
    let cancelled = false;
    let worker: Worker | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function stop() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        worker.terminate();
        worker = null;
      }
    }
    function start(jobMode: DiffMode, fallbackReason: FailureReason | null) {
      stop();
      if (cancelled) return;
      setState({
        selection,
        body: { status: 'loading' },
        effectiveMode: jobMode,
        fallbackReason,
        retryReason: null,
        generation: id,
      });
      let settled = false;
      function fail(reason: FailureReason, diagnostic?: FailureDiagnostic, preview?: RawPreview) {
        if (cancelled || settled) return;
        settled = true;
        const policy = FAILURE_POLICY[reason];
        if (policy.log)
          console[policy.log]('[diff-presentation] comparison failed', {
            mode: jobMode,
            reason,
            beforeLength: selection.before.length,
            afterLength: selection.after.length,
            diagnostic,
          });
        stop();
        if (jobMode === 'rendered' && policy.sourceFallback) start('source', reason);
        else
          setState({
            selection,
            effectiveMode: 'source',
            fallbackReason: reason,
            retryReason: getRetryReason(reason, fallbackReason),
            generation: id,
            body: {
              status: 'raw',
              ...(preview ??
                prepareRawPreview(selection.before, selection.after, MAIN_PREVIEW_SCAN_CEILING)),
            },
          });
      }
      if (jobMode === 'rendered' && !acceptsRenderedInput(selection.before, selection.after)) {
        fail('ceiling');
        return;
      }
      if (jobMode === 'source' && !acceptsPreviewInput(selection.before, selection.after)) {
        fail('ceiling');
        return;
      }
      let ready = false;
      try {
        worker = new Worker(new URL('./diff.worker.ts', import.meta.url), { type: 'module' });
        const currentWorker = worker;
        const created = performance.now();
        timer = setTimeout(
          () => fail('startup', deadlineDiagnostic('startup', WORKER_STARTUP_DEADLINE_MS, created)),
          WORKER_STARTUP_DEADLINE_MS,
        );
        worker.onerror = (event: Event) => {
          const cause = 'error' in event ? event.error : undefined;
          const message =
            'message' in event && typeof event.message === 'string' ? event.message : '';
          const error =
            cause ??
            new Error(
              message ||
                (ready
                  ? 'Worker failed without error details'
                  : 'Worker script could not be loaded'),
            );
          fail(
            ready
              ? 'worker'
              : (cause == null && !message) || isChunkLoadError(error)
                ? 'load'
                : 'initialization',
            failureDiagnostic(ready ? 'transport' : 'startup', error),
          );
        };
        worker.onmessageerror = () =>
          fail(
            ready ? 'worker' : 'initialization',
            failureDiagnostic('transport', new Error('Worker reply could not be deserialized')),
          );
        worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
          if (cancelled || settled) return;
          const reply = event.data;
          if ('kind' in reply) {
            ready = true;
            if (timer !== undefined) clearTimeout(timer);
            const posted = performance.now();
            timer = setTimeout(
              () => fail('budget', deadlineDiagnostic('deadline', JOB_DEADLINE_MS, posted)),
              JOB_DEADLINE_MS,
            );
            try {
              const job = {
                mode: jobMode,
                identity: selection.identity,
                before: selection.before,
                after: selection.after,
              } satisfies DiffJob;
              currentWorker.postMessage(job);
            } catch (error) {
              fail('worker', failureDiagnostic('transport', error));
            }
            return;
          }
          if (!reply.ok) {
            fail(reply.reason, reply.diagnostic, reply.preview);
            return;
          }
          let body: PresentationBody;
          try {
            if (reply.mode === 'source') body = { status: 'source', diff: reply.diff };
            else body = { status: 'rendered', stat: reply.stat, diff: hydrateRenderedReply(reply) };
          } catch (error) {
            fail('schema', failureDiagnostic('hydrate', error));
            return;
          }
          settled = true;
          stop();
          setState({
            selection,
            body,
            effectiveMode: jobMode,
            fallbackReason,
            retryReason: getRetryReason(fallbackReason),
            generation: id,
          });
        };
      } catch (error) {
        fail(
          isChunkLoadError(error) ? 'load' : 'initialization',
          failureDiagnostic('startup', error),
        );
      }
    }
    start(mode, null);
    return () => {
      cancelled = true;
      stop();
    };
  }, [identity, before, after, mode, attempt]);

  if (!input)
    return {
      body: { status: 'idle' },
      effectiveMode: mode,
      fallbackReason: null,
      retryReason: null,
      generation: state.generation,
      retry,
      reportSourceRenderFailure,
    };
  if (
    state.selection === null ||
    state.selection.attempt !== attempt ||
    state.selection.identity !== identity ||
    state.selection.before !== before ||
    state.selection.after !== after ||
    state.selection.mode !== mode
  ) {
    return {
      body: { status: 'loading' },
      effectiveMode: mode,
      fallbackReason: null,
      retryReason: null,
      generation: state.generation + 1,
      retry,
      reportSourceRenderFailure,
    };
  }
  return { ...state, retry, reportSourceRenderFailure };
}
