import type { ServerResponse } from 'node:http';
import { type ProblemType, stripPathspecMagic } from '@inkeep/openknowledge-core';
import type { ErrorAnswer } from '@inkeep/openknowledge-core/public-api/error-answer';
import { getLogger } from '../runtime-logger.ts';
import { apiErrorCounter, recordApiProblem } from './api-problem.ts';
import { recordAnswerAfterClose } from './client-disconnect.ts';
import { REQUEST_ID_HEADER, stampedRequestId } from './request-id.ts';

export interface ErrorAnswerRecord {
  readonly handler: string;
  readonly type: ProblemType;
  readonly title: string;
  readonly detail?: string;
  readonly cause?: unknown;
}

export function writeErrorAnswer(
  res: ServerResponse,
  answer: ErrorAnswer,
  record: ErrorAnswerRecord,
): void {
  const requestId = stampedRequestId(res.req);
  const problem = {
    type: record.type,
    title: stripPathspecMagic(record.title),
    status: answer.status,
    detail: record.detail === undefined ? undefined : stripPathspecMagic(record.detail),
  };
  const recorded = { cause: record.cause, handler: record.handler, requestId };
  if (recordAnswerAfterClose(res, answer.status)) {
    if (answer.status >= 500) recordApiProblem(problem, recorded);
    return;
  }
  if (res.headersSent || res.writableEnded || res.destroyed) {
    getLogger('http').error(
      {
        event: 'api.error.double-write',
        requestId,
        type: record.type,
        status: answer.status,
        handler: record.handler,
      },
      'writeErrorAnswer called after headers already sent — suppressed',
    );
    apiErrorCounter().add(1, {
      type: 'urn:openknowledge:error:internal',
      handler: record.handler,
    });
    return;
  }
  recordApiProblem(problem, recorded);
  res.writeHead(answer.status, { ...answer.headers, [REQUEST_ID_HEADER]: requestId });
  res.end(answer.body);
}
