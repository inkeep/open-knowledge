import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { useEffect, useRef, useState } from 'react';
import {
  PRINCIPAL_RESOLVING,
  type PrincipalEvent,
  type PrincipalEventKind,
  type PrincipalReadFailure,
  type PrincipalState,
  type PrincipalStateLabel,
  type PrincipalStep,
  principalFailureRetries,
  principalStateLabel,
  stepPrincipal,
} from '@/comments/machines/principal-machine';
import { trackCommentsTransitions } from '@/comments/machines/transition-telemetry';
import { getBrowserBrainPrincipal, isCloudHost } from '@/lib/brain-capabilities';
import {
  LocalIdentityReadError,
  readCloudBrainPrincipal,
  readLocalBrainPrincipal,
} from '@/lib/brain-principal';
import { getShownBrain, registerBrainScopeReset, type ShownBrain } from '@/lib/brain-scope';
import { createConnectivityRetry, isNetworkFailure } from '@/lib/connectivity-retry';
import { isTransientFailure } from '@/lib/data/resource-error';
import { noteFolderBrainPrincipal } from '@/lib/follow-principal';
import { type PrincipalIdentity, PrincipalIdentitySchema } from '@/lib/principal-identity';
import type { ProviderPool } from './provider-pool';
import { tabSessionId } from './tab-identity';

let principalFetchWarned = false;
function warnPrincipalFetchOnce(err: unknown): void {
  if (principalFetchWarned) return;
  principalFetchWarned = true;
  console.warn(
    '[principal-fetch] failed to resolve principal — falling back to random identity.',
    err,
  );
}

function classifyApiStatus(
  status: number,
  source: 'api',
): Exclude<PrincipalReadFailure, 'identity-refused' | 'unreachable' | 'unreadable' | 'internal'> {
  if (status === 429) return 'throttled';
  if (isTransientFailure({ status, source })) return 'unavailable';
  if (status === 401 || status === 403 || status === 404) return 'refused';
  return status >= 500 ? 'server-error' : 'rejected';
}

export function classifyPrincipalReadFailure(
  error: unknown,
): Exclude<PrincipalReadFailure, 'identity-refused'> {
  if (isNetworkFailure(error)) return 'unreachable';
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'unreachable';
  if (error instanceof LocalIdentityReadError)
    return error.status === null ? 'unreadable' : classifyApiStatus(error.status, 'api');
  const { source, status } = classifyPublicApiError(error);
  switch (source) {
    case 'transport':
      return 'unreachable';
    case 'api':
      return classifyApiStatus(status, source);
    case 'gateway':
      if (status === 429) return 'throttled';
      return isTransientFailure({ status: status ?? null, source }) ? 'unavailable' : 'unreadable';
    case 'response':
      return 'unreadable';
    case 'client':
    case 'unknown':
      return 'internal';
  }
}

export interface PrincipalReader {
  retry(): void;
  dispose(): void;
}

export interface PrincipalReaderOptions {
  readonly from: PrincipalState;
  readonly read: (signal: AbortSignal) => Promise<unknown>;
  readonly onKnown: (principal: PrincipalIdentity) => void;
  readonly onChange: (state: PrincipalState, event: PrincipalEventKind) => void;
}

export function startPrincipalReader({
  from,
  read,
  onKnown,
  onChange,
}: PrincipalReaderOptions): PrincipalReader {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let state = from;
  function dispatch(event: PrincipalEvent): PrincipalStep {
    const { step, next } = stepPrincipal(state, event);
    if (next !== state) {
      state = next;
      onChange(next, event.kind);
    }
    return step;
  }
  const recovery = createConnectivityRetry(() => {
    if (dispatch({ kind: 'read-started' }).kind === 'move') attempt();
  });
  function failed(reason: Exclude<PrincipalReadFailure, 'identity-refused'>, error: unknown): void {
    warnPrincipalFetchOnce(error);
    if (dispatch({ kind: 'read-failed', reason }).kind !== 'move') return;
    if (principalFailureRetries(reason)) recovery.failed();
    else recovery.reached();
  }
  function answered(json: unknown): void {
    if (signal.aborted) return;
    const parsed = PrincipalIdentitySchema.safeParse(json);
    if (!parsed.success) {
      failed('unreadable', parsed.error);
      return;
    }
    try {
      onKnown(parsed.data);
    } catch (error) {
      warnPrincipalFetchOnce(error);
      if (dispatch({ kind: 'bind-failed' }).kind === 'move') recovery.reached();
      return;
    }
    dispatch({ kind: 'read-succeeded', principal: parsed.data });
    recovery.succeeded();
  }
  function attempt(): void {
    read(signal).then(answered, (err: unknown) => {
      if (signal.aborted) return;
      failed(classifyPrincipalReadFailure(err), err);
    });
  }
  dispatch({ kind: 'read-started' });
  attempt();
  return {
    retry() {
      if (signal.aborted || dispatch({ kind: 'read-started' }).kind !== 'move') return;
      recovery.reached();
      attempt();
    },
    dispose() {
      recovery.dispose();
      lifetime.abort();
    },
  };
}

async function readBoundOrBrainPrincipal(signal: AbortSignal): Promise<unknown> {
  const bound = getBrowserBrainPrincipal();
  if (bound !== null) return bound;
  return isCloudHost() ? readCloudBrainPrincipal(signal) : readLocalBrainPrincipal(signal);
}

export function usePrincipalReadiness(
  pool: ProviderPool | null,
  readOnlyPrincipal: PrincipalIdentity | undefined,
): { readonly state: PrincipalState; readonly retry: () => void } {
  const [initial] = useState<PrincipalState>(() =>
    readOnlyPrincipal === undefined
      ? PRINCIPAL_RESOLVING
      : { kind: 'known', principal: readOnlyPrincipal },
  );
  const [state, setState] = useState(initial);
  const [tracker] = useState(() =>
    trackCommentsTransitions<PrincipalStateLabel, PrincipalEventKind>(
      'principal',
      principalStateLabel(initial),
    ),
  );
  const latest = useRef(initial);
  const reader = useRef<PrincipalReader | null>(null);
  const readOnly = readOnlyPrincipal !== undefined;
  useEffect(() => {
    if (pool === null || readOnly) return;
    let readFor: ShownBrain | null = null;
    const current = startPrincipalReader({
      from: latest.current,
      read: (signal) => {
        readFor = getShownBrain();
        return readBoundOrBrainPrincipal(signal);
      },
      onKnown: (principal) => {
        pool.setTabIdentity({ principalId: principal.id, tabSessionId });
        noteFolderBrainPrincipal(readFor, principal.id);
      },
      onChange: (next, event) => {
        latest.current = next;
        setState(next);
        tracker.enter(principalStateLabel(next), event);
      },
    });
    reader.current = current;
    return () => {
      current.dispose();
      if (reader.current === current) reader.current = null;
    };
  }, [pool, readOnly, tracker]);
  return { state, retry: () => reader.current?.retry() };
}

registerBrainScopeReset(() => {
  principalFetchWarned = false;
});

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    principalFetchWarned = false;
  });
}
