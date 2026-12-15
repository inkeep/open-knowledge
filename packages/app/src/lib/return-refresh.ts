import {
  captureLiveMark,
  type LiveMark,
  liveSince,
  systemChannelState,
} from './system-channel-liveness';

export const RETURN_PAIR_WINDOW_MS = 1_000;

export type FreshnessSource =
  | { readonly kind: 'project-changes' }
  | { readonly kind: 'max-age'; readonly maxAgeMs: number };

export const BRAIN_CHANGES: FreshnessSource = { kind: 'project-changes' };

export function maxAge(maxAgeMs: number): FreshnessSource {
  return { kind: 'max-age', maxAgeMs };
}

export interface FetchStamp {
  readonly connection: LiveMark;
  readonly at: number;
}

export function stampFetch(): FetchStamp {
  return { connection: captureLiveMark(), at: Date.now() };
}

export interface Freshness {
  confirm(stamp: FetchStamp): void;
  invalidate(): void;
  isDue(): boolean;
  msUntilDue(): number;
}

function msUntilDue(source: FreshnessSource, confirmed: FetchStamp | null): number {
  if (source.kind === 'max-age') {
    if (confirmed === null) return 0;
    const age = Date.now() - confirmed.at;
    return age >= 0 && age < source.maxAgeMs ? source.maxAgeMs - age : 0;
  }
  switch (systemChannelState()) {
    case 'unbound':
      return 0;
    case 'down':
      return Number.POSITIVE_INFINITY;
    case 'live':
      return confirmed !== null && confirmed.connection === captureLiveMark()
        ? Number.POSITIVE_INFINITY
        : 0;
  }
}

export function createFreshness(source: FreshnessSource, confirmedBy?: FetchStamp): Freshness {
  let confirmed = confirmedBy ?? null;
  return {
    confirm(stamp) {
      confirmed = stamp;
    },
    invalidate() {
      confirmed = null;
    },
    isDue: () => msUntilDue(source, confirmed) === 0,
    msUntilDue: () => msUntilDue(source, confirmed),
  };
}

export function refetchOnReturn(query: {
  readonly state: { readonly dataUpdatedAt: number; readonly isInvalidated: boolean };
}): boolean {
  switch (systemChannelState()) {
    case 'unbound':
      return true;
    case 'down':
      return false;
    case 'live':
      return query.state.isInvalidated || query.state.dataUpdatedAt < liveSince();
  }
}

type ReturnSource = 'focus' | 'visible';

const returnListeners = new Set<() => void>();
let pendingPair: { source: ReturnSource; at: number } | null = null;
let uninstallReturnEvents: (() => void) | null = null;

function returned(source: ReturnSource): void {
  const now = Date.now();
  const paired =
    pendingPair !== null &&
    pendingPair.source !== source &&
    now - pendingPair.at < RETURN_PAIR_WINDOW_MS;
  pendingPair = paired ? null : { source, at: now };
  if (paired) return;
  for (const listener of returnListeners) listener();
}

function installReturnEvents(): () => void {
  const onFocus = () => {
    if (document.visibilityState !== 'hidden') returned('focus');
  };
  const onBlur = () => {
    pendingPair = null;
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') returned('visible');
    else pendingPair = null;
  };
  window.addEventListener('focus', onFocus);
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('blur', onBlur);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    pendingPair = null;
  };
}

export function subscribeToReturn(listener: () => void): () => void {
  returnListeners.add(listener);
  if (uninstallReturnEvents === null && typeof window !== 'undefined')
    uninstallReturnEvents = installReturnEvents();
  return () => {
    returnListeners.delete(listener);
    if (returnListeners.size > 0 || uninstallReturnEvents === null) return;
    uninstallReturnEvents();
    uninstallReturnEvents = null;
  };
}

export function refreshOnReturn(
  freshness: Pick<Freshness, 'isDue'>,
  refresh: () => void,
): () => void {
  return subscribeToReturn(() => {
    if (freshness.isDue()) refresh();
  });
}

export function routeQueryFocusToReturns(manager: {
  setEventListener(setup: (onFocus: () => void) => () => void): void;
}): void {
  manager.setEventListener((onFocus) => subscribeToReturn(onFocus));
}
