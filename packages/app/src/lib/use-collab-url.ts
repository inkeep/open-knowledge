/**
 * This follows precedent #bridge-invariants-enforced(settlement-based-propagation): implicit time-coupling is a test smell, so the primitive accepts
 * `now / setTimeout / clearTimeout` as deps.
 */
import type { CloudBrainId } from '@inkeep/openknowledge-core/names';
import { useEffect, useRef, useState } from 'react';
import { setCommentsAvailable } from '@/comments/provider';
import { type FetchApiConfigResult, fetchApiConfig, readSharedApiConfig } from '@/lib/api-config';
import {
  type CloudReleaseFloorVerdict,
  isAppUpdateRequired,
  reportAppUpdateRequired,
} from '@/lib/app-update-required';
import { getControlPlane, isDesktopPage } from '@/lib/brain-capabilities';
import {
  type LocalPageServer,
  localPageServer,
  type ShownBrain,
  shownCollaborationAddress,
  useShownBrain,
} from '@/lib/brain-scope';
import { readShownBrainServer } from '@/lib/brain-server-facts';
import { defaultCollabWsUrl } from '@/lib/cc1';
import { CLOUD_CREATION_SETTLES_WITHIN_MS } from '@/lib/cloud-creation-window';
import { getCollaborationLiveness } from '@/lib/collaboration-liveness-runtime';
import { clients } from '@/lib/data/clients/installed-clients';
import { setServerSkillMoves } from '@/lib/server-skill-moves';
import '@/lib/desktop-bridge-types';

const INITIAL_DELAY_MS = 2_000;
const MAX_DELAY_MS = 15_000;
const LIVE_MAX_DELAY_MS = 60_000;
const LIVE_RETRY_JITTER_FLOOR = 0.5;
export const TERMINAL_AFTER_MS = 30_000;
export const RELEASE_FLOOR_REREAD_MS = 60_000;

export type CollabUrlError =
  | { kind: 'error'; code: number | 'network' | 'invalid-body' | 'brain-importing' }
  | { kind: 'null-collab' };

function collabErrorLabel(err: CollabUrlError | null): string {
  if (err === null) return 'none';
  return err.kind === 'error' ? String(err.code) : err.kind;
}

export function isCloudAuthRejection(err: CollabUrlError | null): boolean {
  return err?.kind === 'error' && (err.code === 401 || err.code === 403);
}

interface UseCollabUrlState {
  localServer?: LocalPageServer;
  collabUrl: string | null;
  attempts: number;
  terminal: boolean;
  lastError: CollabUrlError | null;
  retry: () => void;
}

interface CollabPollState {
  localServer?: LocalPageServer;
  collabUrl: string | null;
  attempts: number;
  terminal: boolean;
  lastError: CollabUrlError | null;
}

const NO_COLLABORATION: CollabPollState = {
  collabUrl: null,
  attempts: 0,
  terminal: false,
  lastError: null,
};

function servedState(collabUrl: string): CollabPollState {
  return { collabUrl, attempts: 0, terminal: false, lastError: null };
}

export function initialCollabUrlState(shown: ShownBrain | null): CollabPollState {
  if (shown === null || shown.kind === 'cloud') return NO_COLLABORATION;
  const address = shownCollaborationAddress(shown);
  if (address === null) return NO_COLLABORATION;
  return shown.kind === 'local'
    ? {
        ...servedState(address),
        localServer: { origin: shown.server, brainId: shown.brain.brainId },
      }
    : servedState(address);
}

interface CollabPollHandle {
  cancel: () => void;
}

interface CollabPollDeps {
  fetchConfig: (signal: AbortSignal) => Promise<FetchApiConfigResult>;
  fallbackUrl: () => string;
  now: () => number;
  setTimeout: (cb: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout: (handle: ReturnType<typeof globalThis.setTimeout>) => void;
  random?: () => number;
  onStateChange: (state: CollabPollState) => void;
  liveCollabUrl?: string;
  terminalAfterMs?: number;
  answeredFailureLimitMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  log?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
  };
}

export const CLOUD_COLLAB_POLL_LIMITS = {
  terminalAfterMs: Number.POSITIVE_INFINITY,
  answeredFailureLimitMs: CLOUD_CREATION_SETTLES_WITHIN_MS,
} satisfies Pick<CollabPollDeps, 'terminalAfterMs' | 'answeredFailureLimitMs'>;

export function runCollabUrlPoll(deps: CollabPollDeps): CollabPollHandle {
  const terminalAfterMs = deps.terminalAfterMs ?? TERMINAL_AFTER_MS;
  const answeredFailureLimitMs = deps.answeredFailureLimitMs ?? Number.POSITIVE_INFINITY;
  const initialDelayMs = deps.initialDelayMs ?? INITIAL_DELAY_MS;
  let liveCollabUrl = deps.liveCollabUrl ?? null;
  const maxDelayMs = () =>
    deps.maxDelayMs ?? (liveCollabUrl === null ? MAX_DELAY_MS : LIVE_MAX_DELAY_MS);
  const random = deps.random ?? Math.random;
  const log = deps.log ?? { info: console.info, warn: console.warn };

  const ac = new AbortController();
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let delay = initialDelayMs;
  let attempt = 0;
  let cancelled = false;
  let nullCollabLogged = false;
  let lastError: CollabUrlError | null = null;
  let answeredFailureSince: number | null = null;
  const startedAt = deps.now();

  const tick = async (): Promise<void> => {
    attempt += 1;
    let resolved: string | null = null;
    let readError: CollabUrlError | null = null;
    let readFailure: string | null = null;
    try {
      const result = await deps.fetchConfig(ac.signal);
      if (result.status === 'absent') {
        resolved = deps.fallbackUrl();
        lastError = null;
      } else if (result.status === 'ok' && result.config.collabUrl !== null) {
        resolved = result.config.collabUrl;
        lastError = null;
      } else if (result.status === 'ok') {
        if (!nullCollabLogged) {
          nullCollabLogged = true;
          log.info('[collab-url] server responded but server.lock has no port yet — retrying');
        }
        lastError = { kind: 'null-collab' };
      } else if (result.status === 'error') {
        lastError = { kind: 'error', code: result.code };
        readError = lastError;
      } else {
        result satisfies never;
      }
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      lastError = { kind: 'error', code: 'network' };
      readError = lastError;
      readFailure = `threw ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
    }

    if (cancelled) return;

    if (resolved !== null) {
      log.info(
        `[collab-url] collab URL resolved after ${attempt} ${attempt === 1 ? 'attempt' : 'attempts'} in ${deps.now() - startedAt}ms`,
      );
      deps.onStateChange({
        collabUrl: resolved,
        attempts: attempt,
        terminal: false,
        lastError: null,
      });
      return;
    }

    const now = deps.now();
    if (isCloudAuthRejection(lastError) && liveCollabUrl !== null) {
      liveCollabUrl = null;
      answeredFailureSince = now;
      delay = Math.min(delay, maxDelayMs());
    }
    let gaveUpAfterMs = now - startedAt >= terminalAfterMs ? now - startedAt : null;
    if (
      lastError?.kind === 'error' &&
      lastError.code !== 'network' &&
      lastError.code !== 'brain-importing'
    ) {
      answeredFailureSince ??= now;
      if (now - answeredFailureSince > answeredFailureLimitMs)
        gaveUpAfterMs = now - answeredFailureSince;
    }
    if (gaveUpAfterMs !== null && liveCollabUrl === null) {
      log.warn(
        `[collab-url] brain bootstrap giving up after ${gaveUpAfterMs}ms without a collab URL (last error ${collabErrorLabel(lastError)})`,
      );
      deps.onStateChange({ collabUrl: null, attempts: attempt, terminal: true, lastError });
      return;
    }

    const wait =
      liveCollabUrl === null
        ? delay
        : Math.max(
            initialDelayMs,
            Math.ceil(delay * (LIVE_RETRY_JITTER_FLOOR + random() * (1 - LIVE_RETRY_JITTER_FLOOR))),
          );
    if (readError !== null)
      log.warn(
        `[collab-url] brain bootstrap error (${readFailure ?? collabErrorLabel(readError)}) — retrying in ${wait}ms`,
      );
    deps.onStateChange({
      collabUrl: liveCollabUrl,
      attempts: attempt,
      terminal: false,
      lastError,
    });
    timer = deps.setTimeout(() => {
      void tick();
    }, wait);
    delay = Math.min(delay * 2, maxDelayMs());
  };

  void tick();

  return {
    cancel: () => {
      cancelled = true;
      ac.abort();
      if (timer !== null) {
        deps.clearTimeout(timer);
        timer = null;
      }
    },
  };
}

export function loadCloudBrainConfig(
  fetchConfig: (signal: AbortSignal) => Promise<FetchApiConfigResult>,
  onStateChange: (state: CollabPollState) => void = () => {},
  readReleaseFloor: (signal: AbortSignal) => Promise<CloudReleaseFloorVerdict> = () =>
    Promise.resolve({ kind: 'supported' }),
  liveCollabUrl?: string,
): CollabPollHandle {
  if (isAppUpdateRequired()) return { cancel: () => {} };
  const release = new AbortController();
  let connected = false;
  let reread: ReturnType<typeof globalThis.setTimeout> | undefined;
  const poll = runCollabUrlPoll({
    fetchConfig: async (signal) => {
      const result = await fetchConfig(signal);
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      return result.status === 'absent' ? { status: 'error', code: 'invalid-body' } : result;
    },
    fallbackUrl: () => shownCollaborationAddress() ?? '',
    now: Date.now,
    setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle),
    onStateChange: (state) => {
      if (state.collabUrl !== null && state.lastError === null) {
        connected = true;
        globalThis.clearTimeout(reread);
      }
      onStateChange(state);
    },
    liveCollabUrl,
    ...CLOUD_COLLAB_POLL_LIMITS,
  });
  const readFloor = (): void => {
    void readReleaseFloor(release.signal).then(
      (verdict) => {
        if (release.signal.aborted) return;
        if (verdict.kind === 'outdated') {
          reportAppUpdateRequired(verdict.reason);
          return;
        }
        if (verdict.kind === 'unknown' && !connected)
          reread = globalThis.setTimeout(readFloor, RELEASE_FLOOR_REREAD_MS);
      },
      (err: unknown) => {
        if (release.signal.aborted) return;
        console.error('[collab-url] release floor check threw', err);
        if (!connected) reread = globalThis.setTimeout(readFloor, RELEASE_FLOOR_REREAD_MS);
      },
    );
  };
  readFloor();
  return {
    cancel: () => {
      release.abort();
      globalThis.clearTimeout(reread);
      poll.cancel();
    },
  };
}

interface LoopState {
  token: number;
}

interface LiveCloudCollabUrl {
  brainId: CloudBrainId;
  collabUrl: string;
}

async function readEndpointReleaseFloor(signal: AbortSignal): Promise<CloudReleaseFloorVerdict> {
  const thisComputer = clients().thisComputer;
  if (thisComputer === null) return { kind: 'supported' };
  const release = await thisComputer.api.cloudRelease.get(undefined, { signal });
  switch (release.kind) {
    case 'current':
      return { kind: 'supported' };
    case 'outdated':
      return {
        kind: 'outdated',
        reason: {
          source: 'release-floor',
          appVersion: release.appVersion,
          minAppVersion: release.minAppVersion,
        },
      };
    case 'unavailable':
    case 'unknown':
      return { kind: 'unknown' };
  }
}

function applyServedBrainFacts(signal: AbortSignal): void {
  readShownBrainServer(signal).then(
    (facts) => {
      if (signal.aborted) return;
      setCommentsAvailable(facts.serves.comments);
      setServerSkillMoves(facts.serves.skillMoves);
      getCollaborationLiveness().setMode(facts.collaborationKeepAlive === 'ping' ? 'ping' : null);
    },
    (error: unknown) => {
      if (!signal.aborted) console.warn('[collab-url] the brain server facts read failed', error);
    },
  );
}

export function useCollabUrl(enabled = true): UseCollabUrlState {
  const shown = useShownBrain();
  const [state, setState] = useState<CollabPollState>(() => initialCollabUrlState(shown));
  const retryTokenRef = useRef<LoopState>({ token: 0 });
  const liveCloudUrlRef = useRef<LiveCloudCollabUrl | null>(null);
  const [retrySignal, setRetrySignal] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    void retrySignal;
    const token = ++retryTokenRef.current.token;
    const publish = (next: CollabPollState) => {
      if (token !== retryTokenRef.current.token) return;
      liveCloudUrlRef.current =
        shown?.kind === 'cloud' && next.collabUrl !== null
          ? { brainId: shown.brain.brainId, collabUrl: next.collabUrl }
          : null;
      setState(next);
    };

    if (!isDesktopPage()) {
      let sharesOpeningRead = retrySignal === 0;
      const handle = runCollabUrlPoll({
        fetchConfig: (signal) => {
          if (!sharesOpeningRead) return fetchApiConfig(signal);
          sharesOpeningRead = false;
          return readSharedApiConfig();
        },
        fallbackUrl: defaultCollabWsUrl,
        now: Date.now,
        setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
        clearTimeout: (h) => globalThis.clearTimeout(h),
        onStateChange: (next) => {
          const server = localPageServer();
          publish(server?.brainId === undefined ? next : { ...next, localServer: server });
        },
        ...(getControlPlane().kind === 'cloud' ? CLOUD_COLLAB_POLL_LIMITS : {}),
      });
      return () => {
        handle.cancel();
      };
    }

    if (shown === null) {
      publish(NO_COLLABORATION);
      return;
    }

    if (shown.kind !== 'cloud') {
      publish(initialCollabUrlState(shown));
      const facts = new AbortController();
      applyServedBrainFacts(facts.signal);
      return () => {
        facts.abort();
      };
    }

    let rejected = false;
    const live = liveCloudUrlRef.current;
    const handle = loadCloudBrainConfig(
      fetchApiConfig,
      (next) => {
        rejected = isCloudAuthRejection(next.lastError);
        publish(next);
      },
      window.okDesktop === undefined ? undefined : readEndpointReleaseFloor,
      live?.brainId === shown.brain.brainId ? live.collabUrl : undefined,
    );
    const reconnect = () => {
      retryTokenRef.current.token += 1;
      setState((prev) => ({ ...prev, terminal: false, lastError: null }));
      setRetrySignal((value) => value + 1);
    };
    const stopSignals = clients().signals.subscribe((signal) => {
      if (rejected && signal === 'account') reconnect();
    });
    window.addEventListener('online', reconnect);
    return () => {
      handle.cancel();
      stopSignals();
      window.removeEventListener('online', reconnect);
    };
  }, [retrySignal, enabled, shown]);

  const retry = () => {
    retryTokenRef.current.token += 1;
    setState((prev) => ({ ...prev, terminal: false, lastError: null }));
    setRetrySignal((v) => v + 1);
  };

  return { ...state, retry };
}
