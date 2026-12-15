import { COLLABORATION_CLOSE_REASON } from '@inkeep/openknowledge-core/cloud-request-headers';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { readShownBrainServer } from './brain-server-facts';

export const REFUSED_CONNECTS_BEFORE_PROBE = 3;
export const REFUSAL_PROBE_INTERVAL_MS = 60_000;
export const REFUSAL_PROBE_TIMEOUT_MS = 45_000;

type CloseEvent = { event?: { code?: number; reason?: string } };

export interface SocketEvents {
  on(event: 'open' | 'close', listener: (event?: CloseEvent) => void): unknown;
  off(event: 'open' | 'close', listener: (event?: CloseEvent) => void): unknown;
}

export interface BrainSessionProbe {
  readonly outcome: 'accepted' | 'refused' | 'unavailable';
  readonly status: number;
  readonly requestId: string | null;
}

interface RefusalSignal {
  readonly trigger: 'authorization-close' | 'probe';
  readonly status: number | null;
  readonly requestId: string | null;
}

export function watchCollaborationRefusals(
  websocket: SocketEvents,
  probe: (signal: AbortSignal) => Promise<BrainSessionProbe>,
  now: () => number = Date.now,
  onRefused?: (signal: RefusalSignal) => void,
): () => void {
  let opened = false;
  let refused = 0;
  let probedAt = Number.NEGATIVE_INFINITY;
  let pending: AbortController | null = null;
  const lifetime = new AbortController();
  const onOpen = (): void => {
    opened = true;
    refused = 0;
  };
  const stop = (): void => {
    lifetime.abort();
    websocket.off('open', onOpen);
    websocket.off('close', onClose);
  };
  const onClose = (close?: CloseEvent): void => {
    if (lifetime.signal.aborted) return;
    const authorizationChanged =
      onRefused !== undefined &&
      close?.event?.code === 1008 &&
      close.event.reason === COLLABORATION_CLOSE_REASON.authorizationChanged;
    if (authorizationChanged) {
      stop();
      onRefused?.({ trigger: 'authorization-close', status: null, requestId: null });
      return;
    }
    if (pending !== null) return;
    if (opened) {
      opened = false;
      return;
    }
    refused += 1;
    if (refused < REFUSED_CONNECTS_BEFORE_PROBE) return;
    const at = now();
    if (at - probedAt < REFUSAL_PROBE_INTERVAL_MS) return;
    probedAt = at;
    const deadline = new AbortController();
    pending = deadline;
    const timer = setTimeout(() => deadline.abort(), REFUSAL_PROBE_TIMEOUT_MS);
    const signal = AbortSignal.any([lifetime.signal, deadline.signal]);
    const release = () => {
      if (pending === deadline) pending = null;
      clearTimeout(timer);
    };
    signal.addEventListener('abort', release, { once: true });
    void probe(signal)
      .then((outcome) => {
        if (signal.aborted) return;
        if (outcome.outcome !== 'refused') {
          console.warn('[collaboration-refusal] non-final probe', outcome);
          return;
        }
        if (onRefused === undefined) return;
        stop();
        onRefused({ trigger: 'probe', status: outcome.status, requestId: outcome.requestId });
      })
      .catch((err: unknown) => {
        if (!lifetime.signal.aborted)
          console.warn('[collaboration-refusal] session probe failed', err);
      })
      .finally(() => {
        signal.removeEventListener('abort', release);
        release();
      });
  };
  websocket.on('open', onOpen);
  websocket.on('close', onClose);
  return stop;
}

const REFUSED_STATUSES: ReadonlySet<number> = new Set([401, 403, 404]);

export async function probeBrainSession(signal?: AbortSignal): Promise<BrainSessionProbe> {
  const seen: { answer: Response | null } = { answer: null };
  const requestId = () => seen.answer?.headers.get('x-request-id') ?? null;
  try {
    await readShownBrainServer(
      signal ?? AbortSignal.timeout(REFUSAL_PROBE_TIMEOUT_MS),
      (response) => {
        seen.answer = response;
      },
    );
    return { outcome: 'accepted', status: seen.answer?.status ?? 200, requestId: requestId() };
  } catch (error) {
    const { source, status } = classifyPublicApiError(error);
    if (source !== 'api' || status === undefined) throw error;
    return {
      outcome: REFUSED_STATUSES.has(status) ? 'refused' : 'unavailable',
      status,
      requestId: requestId(),
    };
  }
}
