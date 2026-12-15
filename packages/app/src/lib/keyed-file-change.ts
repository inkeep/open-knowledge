import {
  PUBLIC_API_ERROR_STATUS_MAP,
  publicApiCallNotSent,
} from '@inkeep/openknowledge-core/public-api';
import { brainApiFetch } from '@/lib/brain-api-fetch';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import {
  KEYED_FILE_CHANGE_TIMING,
  type KeyedFileChangeTiming,
} from '@/lib/keyed-file-change-timing';
import { type BrainRequestScope, endedScopeInFlight } from '@/lib/public-api-client';
import {
  thrownAsLostConnection,
  thrownWriteMayHaveApplied,
  writeOutcomeUnknown,
} from '@/lib/public-api-failure';
import { offlineWithoutServer } from '@/lib/server-reachability';

type Attempt = { readonly response: Response } | { readonly thrown: unknown };

type FileChangeRequest = RequestInit & {
  readonly body: string;
  readonly scope?: BrainRequestScope;
};

async function attempt(path: string, request: RequestInit): Promise<Attempt> {
  const offlineAtSend = offlineWithoutServer();
  try {
    return { response: await brainApiFetch(path, request) };
  } catch (error) {
    return {
      thrown: offlineAtSend && thrownAsLostConnection(error) ? publicApiCallNotSent(error) : error,
    };
  }
}

function outcomeUnknown(answer: Attempt): boolean {
  return 'response' in answer
    ? writeOutcomeUnknown(answer.response)
    : thrownWriteMayHaveApplied(answer.thrown);
}

function settle(answer: Attempt): Response {
  if ('response' in answer) return answer.response;
  throw answer.thrown;
}

function resendWasSent(resent: Attempt): boolean {
  return 'response' in resent || outcomeUnknown(resent);
}

function resendFoundItsItem(resent: Attempt): boolean {
  return (
    resendWasSent(resent) &&
    !('response' in resent && resent.response.status === PUBLIC_API_ERROR_STATUS_MAP.NOT_FOUND)
  );
}

async function sendWithResends(
  path: string,
  request: FileChangeRequest,
  timing: KeyedFileChangeTiming,
  resendSettles: (resent: Attempt) => boolean,
): Promise<Response> {
  const stopOn = request.scope?.signal ?? getBrainScopeSignal();
  const startedAt = timing.now();
  const withinWindow = (delay: number) => {
    const elapsed = timing.now() - startedAt;
    return elapsed >= 0 && elapsed + delay <= timing.retryWindowMs;
  };
  let answer = await attempt(path, request);
  for (const delay of timing.retryDelaysMs) {
    if (!outcomeUnknown(answer) || stopOn.aborted) break;
    const pause = delay * timing.jitter();
    if (!withinWindow(pause)) break;
    if (!(await timing.wait(pause, stopOn))) break;
    if (stopOn.aborted || !withinWindow(0)) break;
    const retried = await attempt(path, request);
    if (!resendSettles(retried)) break;
    answer = retried;
  }
  if (request.scope?.signal.aborted === true && outcomeUnknown(answer)) throw endedScopeInFlight();
  return settle(answer);
}

const ACTIONS_ON_AN_EXISTING_ITEM: ReadonlySet<string> = new Set([
  '/api/rename-path',
  '/api/duplicate-path',
]);

function bodyFields(request: FileChangeRequest): Record<string, unknown> {
  return JSON.parse(request.body) as Record<string, unknown>;
}

function withoutResends(timing: KeyedFileChangeTiming): KeyedFileChangeTiming {
  return { ...timing, retryDelaysMs: [] };
}

export function sendKeyedFileChange(
  path: string,
  {
    idempotencyKey = crypto.randomUUID(),
    ...request
  }: FileChangeRequest & { readonly idempotencyKey?: string },
  timing: KeyedFileChangeTiming = KEYED_FILE_CHANGE_TIMING,
): Promise<Response> {
  const fields = bodyFields(request);
  const addressedOnlyByPath =
    ACTIONS_ON_AN_EXISTING_ITEM.has(path) && typeof fields.id !== 'string';
  return sendWithResends(
    path,
    { ...request, body: JSON.stringify({ ...fields, idempotencyKey }) },
    addressedOnlyByPath ? withoutResends(timing) : timing,
    resendWasSent,
  );
}

export function sendFileDelete(
  path: string,
  request: FileChangeRequest,
  timing: KeyedFileChangeTiming = KEYED_FILE_CHANGE_TIMING,
): Promise<Response> {
  const fields = bodyFields(request);
  const addressedById = typeof fields.id === 'string' || typeof fields.symlinkId === 'string';
  return sendWithResends(
    path,
    request,
    addressedById ? timing : withoutResends(timing),
    resendFoundItsItem,
  );
}
