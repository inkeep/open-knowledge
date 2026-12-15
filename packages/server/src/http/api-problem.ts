import type { ProblemDetails } from '@inkeep/openknowledge-core';
import type { Counter } from '@opentelemetry/api';
import type { OperationErrorKind } from '../operation-tracing.ts';
import { getLogger, type RuntimeLogger } from '../runtime-logger.ts';
import { CommittedWriteBookkeepingError, CommittedWriteReplayError } from '../storage/providers.ts';
import { getMeter, setActiveSpanAttributes } from '../telemetry-api.ts';

const log = () => getLogger('http');

let _apiErrorCounter: Counter | null = null;
export function apiErrorCounter(): Counter {
  _apiErrorCounter ||= getMeter().createCounter('ok.api.error.count', {
    description: 'API error responses by problem type and handler',
    unit: '1',
  });
  return _apiErrorCounter;
}

export interface ApiProblemRecordOptions {
  cause?: unknown;
  errorKind?: OperationErrorKind;
  extensions?: Record<string, unknown>;
  handler?: string;
  log?: RuntimeLogger;
  logLevel?: 'debug' | 'warn' | 'error';
  requestId?: string;
}

export function recordApiProblem(
  problem: ProblemDetails,
  options: ApiProblemRecordOptions = {},
): void {
  setActiveSpanAttributes({ 'ok.error.instance': problem.instance });
  apiErrorCounter().add(1, {
    type: problem.type,
    ...(options.handler ? { handler: options.handler } : {}),
  });
  const committedFailure =
    options.cause instanceof CommittedWriteBookkeepingError ||
    options.cause instanceof CommittedWriteReplayError
      ? options.cause
      : undefined;
  const logLevel = options.logLevel ?? (problem.status >= 500 ? 'error' : 'warn');
  (options.log ?? log())[logLevel](
    {
      event: 'api.error',
      instance: problem.instance,
      requestId: options.requestId,
      type: problem.type,
      status: problem.status,
      handler: options.handler,
      detail: problem.detail,
      err: committedFailure ? committedFailure.cause : options.cause,
      ...(options.errorKind ? { error_kind: options.errorKind } : {}),
      ...(committedFailure || options.extensions
        ? {
            extensions: {
              ...options.extensions,
              ...(committedFailure
                ? { doc: committedFailure.doc, epoch: committedFailure.epoch, committed: true }
                : {}),
            },
          }
        : {}),
    },
    problem.title,
  );
}

export function _resetApiErrorCounterForTest(): void {
  _apiErrorCounter = null;
}
