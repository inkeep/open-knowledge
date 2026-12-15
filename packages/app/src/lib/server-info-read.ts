import {
  type BrainServerStatus,
  classifyPublicApiError,
  type PublicApiErrorClassification,
} from '@inkeep/openknowledge-core/public-api';
import { registerBrainScopeReset } from './brain-scope';
import { readShownBrainServerStatus } from './brain-server-facts';

interface ServerInfoProblem {
  readonly event: 'ok-server-info-unavailable';
  readonly reason:
    | 'http'
    | Exclude<PublicApiErrorClassification, { readonly source: 'api' }>['kind'];
  readonly status: number | null;
}

export type ServerRead<Answer> =
  | { readonly outcome: 'answered'; readonly answer: Answer }
  | { readonly outcome: 'stopped' }
  | { readonly outcome: 'unavailable' | 'rejected'; readonly problem: ServerInfoProblem };

export function statusMayClearByWaiting(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

export async function settleServerRead<Answer>(
  read: () => Promise<Answer>,
  signal?: AbortSignal,
): Promise<ServerRead<Answer>> {
  try {
    const answer = await read();
    return signal?.aborted ? { outcome: 'stopped' } : { outcome: 'answered', answer };
  } catch (error) {
    if (signal?.aborted) return { outcome: 'stopped' };
    const event = 'ok-server-info-unavailable';
    const failure = classifyPublicApiError(error);
    if (failure.source === 'api')
      return {
        outcome: statusMayClearByWaiting(failure.status) ? 'unavailable' : 'rejected',
        problem: { event, reason: 'http', status: failure.status },
      };
    return {
      outcome: 'unavailable',
      problem: {
        event,
        reason: failure.kind,
        status: null,
      },
    };
  }
}

export function readServerStatus(signal?: AbortSignal): Promise<ServerRead<BrainServerStatus>> {
  return settleServerRead(
    () =>
      readShownBrainServerStatus(
        AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]),
      ),
    signal,
  );
}

const OPENING_READ_REUSE_MS = 5_000;

interface OpeningRead {
  readonly answer: Promise<ServerRead<BrainServerStatus>>;
  answeredAt: number | null;
}

let opening: OpeningRead | null = null;

function openingRead(): OpeningRead {
  if (
    opening !== null &&
    (opening.answeredAt === null || Date.now() - opening.answeredAt < OPENING_READ_REUSE_MS)
  )
    return opening;
  const read: OpeningRead = {
    answer: readServerStatus().then((answer) => {
      if (opening !== read) return answer;
      if (answer.outcome === 'answered') read.answeredAt = Date.now();
      else opening = null;
      return answer;
    }),
    answeredAt: null,
  };
  opening = read;
  return read;
}

export function readOpeningServerStatus(): Promise<ServerRead<BrainServerStatus>> {
  return openingRead().answer;
}

export function takeOpeningServerStatus(): Promise<ServerRead<BrainServerStatus>> {
  const read = openingRead();
  void read.answer.then(() => {
    if (opening === read) opening = null;
  });
  return read.answer;
}

export function forgetOpeningServerStatus(): void {
  opening = null;
}

registerBrainScopeReset(forgetOpeningServerStatus);
