import {
  type ServerInfoSuccess,
  ServerInfoSuccessSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { registerBrainScopeReset } from './brain-scope';

type ServerInfoProblem =
  | {
      readonly event: 'ok-server-info-unavailable';
      readonly reason: 'timeout' | 'network' | 'http' | 'parse';
      readonly status: number | null;
    }
  | { readonly event: 'ok-server-info-schema-mismatch'; readonly issues: readonly unknown[] };

export type ServerInfoRead =
  | { readonly outcome: 'answered'; readonly info: ServerInfoSuccess }
  | { readonly outcome: 'stopped' }
  | { readonly outcome: 'unavailable' | 'rejected'; readonly problem: ServerInfoProblem };

export function warnServerInfoProblem(problem: ServerInfoProblem): void {
  console.warn(JSON.stringify(problem));
}

function unavailable(
  reason: 'timeout' | 'network' | 'http' | 'parse',
  status: number | null = null,
): ServerInfoProblem {
  return { event: 'ok-server-info-unavailable', reason, status };
}

export function statusMayClearByWaiting(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

export async function readServerInfo(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<ServerInfoRead> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/server-info`, {
      signal: AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]),
    });
  } catch (error) {
    if (signal?.aborted) return { outcome: 'stopped' };
    return {
      outcome: 'unavailable',
      problem: unavailable(
        error instanceof DOMException && error.name === 'TimeoutError' ? 'timeout' : 'network',
      ),
    };
  }
  if (signal?.aborted) return { outcome: 'stopped' };
  if (!response.ok)
    return {
      outcome: statusMayClearByWaiting(response.status) ? 'unavailable' : 'rejected',
      problem: unavailable('http', response.status),
    };
  let info: unknown;
  try {
    info = await response.json();
  } catch {
    if (signal?.aborted) return { outcome: 'stopped' };
    return { outcome: 'rejected', problem: unavailable('parse') };
  }
  const result = ServerInfoSuccessSchema.safeParse(info);
  if (!result.success)
    return {
      outcome: 'rejected',
      problem: { event: 'ok-server-info-schema-mismatch', issues: result.error.issues },
    };
  if (signal?.aborted) return { outcome: 'stopped' };
  return { outcome: 'answered', info: result.data };
}

const OPENING_READ_REUSE_MS = 5_000;

interface OpeningRead {
  readonly answer: Promise<ServerInfoRead>;
  answeredAt: number | null;
}

const openingReads = new Map<string, OpeningRead>();

function stillOpening(read: OpeningRead): boolean {
  return read.answeredAt === null || Date.now() - read.answeredAt < OPENING_READ_REUSE_MS;
}

function openingRead(baseUrl: string): OpeningRead {
  const known = openingReads.get(baseUrl);
  if (known !== undefined && stillOpening(known)) return known;
  const read: OpeningRead = {
    answer: readServerInfo(baseUrl).then((answer) => {
      if (openingReads.get(baseUrl) !== read) return answer;
      if (answer.outcome === 'answered') read.answeredAt = Date.now();
      else openingReads.delete(baseUrl);
      return answer;
    }),
    answeredAt: null,
  };
  openingReads.set(baseUrl, read);
  return read;
}

export function readOpeningServerInfo(baseUrl = ''): Promise<ServerInfoRead> {
  return openingRead(baseUrl).answer;
}

export function takeOpeningServerInfo(baseUrl = ''): Promise<ServerInfoRead> {
  const read = openingRead(baseUrl);
  void read.answer.then(() => {
    if (openingReads.get(baseUrl) === read) openingReads.delete(baseUrl);
  });
  return read.answer;
}

export function forgetOpeningServerInfo(): void {
  openingReads.clear();
}

registerBrainScopeReset(forgetOpeningServerInfo);
