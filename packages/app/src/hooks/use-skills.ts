import { isPublicApiScopeEnded } from '@inkeep/openknowledge-core/public-api';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { isProjectSkillBundlePath } from '@inkeep/openknowledge-core/util/doc-name';
import { t } from '@lingui/core/macro';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { callBrainSkills, callDeviceSkills } from '@/lib/brain-api-fetch';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { cloudLoadErrorMessage, isCloudNetworkError } from '@/lib/cloud-network-error';
import { machineSkillsHidden } from '@/lib/device-skills';
import {
  applyOptimisticSkillMoves,
  subscribeToDocumentsChanged,
  subscribeToSkillsChanged,
} from '@/lib/documents-events';
import { parseApiError } from '@/lib/parse-api-error';
import { type BrainRequestScope, takeBrainRequestScope } from '@/lib/public-api-client';
import {
  hasBrainRuntime,
  isRuntimeProfileResolved,
  subscribeRuntimeProfile,
} from '@/lib/runtime-profile';
import { subscribeServerContentChanges } from '@/lib/server-content-changes';
import {
  serverSkillsRevisionReads,
  subscribeServerSkillsRevision,
} from '@/lib/server-skills-revision';
import { SkillsListResponseSchema } from '@/lib/skills-api';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';

export type AsyncState<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error'; message: string };

let lastKnownSkills: readonly SkillsListEntry[] | null = null;
let lastKnownSkillsGeneration = -1;
let lastKnownMachine: { error: string | null; pending: boolean } = { error: null, pending: false };
const pendingCopySplits = new Map<string, number>();
const COPY_SPLIT_GRACE_MS = 2_000;
const COPY_SPLIT_RETRY_MS = 400;

function stabilizeCopySplits(skills: readonly SkillsListEntry[]): {
  readonly skills: readonly SkillsListEntry[];
  readonly retry: boolean;
} {
  if (lastKnownSkills === null) return { skills, retry: false };
  const keyOf = (skill: SkillsListEntry) => `${skill.scope}:${skill.name}`;
  const previousCounts = new Map<string, number>();
  for (const skill of lastKnownSkills) {
    const key = keyOf(skill);
    previousCounts.set(key, (previousCounts.get(key) ?? 0) + 1);
  }
  const currentGroups = new Map<string, SkillsListEntry[]>();
  for (const skill of skills) {
    const key = keyOf(skill);
    currentGroups.set(key, [...(currentGroups.get(key) ?? []), skill]);
  }
  const active = new Set<string>();
  const replacements = new Map<string, SkillsListEntry>();
  const now = Date.now();
  for (const previous of lastKnownSkills) {
    const key = keyOf(previous);
    if (previousCounts.get(key) !== 1 || previous.hosts.length < 2) continue;
    const group = currentGroups.get(key) ?? [];
    if (group.length < 2) continue;
    const currentHosts = new Set(group.flatMap((skill) => skill.hosts));
    if (
      currentHosts.size !== previous.hosts.length ||
      !previous.hosts.every((host) => currentHosts.has(host))
    )
      continue;
    active.add(key);
    const since = pendingCopySplits.get(key) ?? now;
    pendingCopySplits.set(key, since);
    if (now - since < COPY_SPLIT_GRACE_MS) replacements.set(key, previous);
  }
  for (const key of pendingCopySplits.keys()) {
    if (!active.has(key) || !replacements.has(key)) pendingCopySplits.delete(key);
  }
  if (replacements.size === 0) return { skills, retry: false };
  const emitted = new Set<string>();
  return {
    skills: skills.flatMap((skill) => {
      const key = keyOf(skill);
      const replacement = replacements.get(key);
      if (replacement === undefined) return [skill];
      if (emitted.has(key)) return [];
      emitted.add(key);
      return [replacement];
    }),
    retry: true,
  };
}

type SkillSources = {
  payload: unknown;
  machineError: string | null;
  revisioned: boolean;
  machinePending: boolean;
};
type SkillSourcesResponse = SkillSources & { generation: number };

let inFlightSkills: Promise<SkillSourcesResponse> | null = null;
let lastSkills: SkillSourcesResponse | null = null;
let skillsGeneration = 0;
let shownRevision: string | undefined;
let reconnectAwaitsReadAfter: number | null = null;

function invalidateSkills(): void {
  skillsGeneration += 1;
}

export function isSkillsListCurrent(generation: number): boolean {
  return generation === skillsGeneration;
}

function settleReconnect(serverRevision: string | undefined, read: number): void {
  if (reconnectAwaitsReadAfter === null || read <= reconnectAwaitsReadAfter) return;
  reconnectAwaitsReadAfter = null;
  if (serverRevision === undefined || serverRevision !== shownRevision) invalidateSkills();
}

function announcesSkillContent(documentPaths: readonly string[] | undefined): boolean {
  return documentPaths === undefined || documentPaths.some(isProjectSkillBundlePath);
}

let invalidationSubscribed = false;
function ensureInvalidationSubscribed(): void {
  if (invalidationSubscribed || typeof window === 'undefined') return;
  invalidationSubscribed = true;
  subscribeToSkillsChanged(invalidateSkills);
  subscribeToDocumentsChanged((channels, scope) => {
    if (!channels.includes('files')) return;
    if (scope?.reconnect === true && shownRevision !== undefined)
      reconnectAwaitsReadAfter = serverSkillsRevisionReads();
    else invalidateSkills();
  });
  subscribeServerContentChanges((documentPaths) => {
    if (announcesSkillContent(documentPaths)) invalidateSkills();
  });
  subscribeServerSkillsRevision(settleReconnect);
  subscribeRuntimeProfile(invalidateSkills);
}

function skillRuntimeSource(): string {
  return `${isRuntimeProfileResolved()}:${hasBrainRuntime()}:${!machineSkillsHidden()}`;
}

const SKILLS_REQUEST_TIMEOUT_MS = 20_000;

function requestSkillList(global: boolean, scope: BrainRequestScope): Promise<unknown> {
  const signal = AbortSignal.timeout(SKILLS_REQUEST_TIMEOUT_MS);
  const response = global
    ? callDeviceSkills('list', { signal })
    : callBrainSkills('list', { signal, scope });
  return response.then(async (r) => {
    if (r.status === 501 && !global) return { skills: [], truncated: false };
    if (!r.ok) {
      const body = (await r.json().catch(() => null)) as unknown;
      throw new Error(parseApiError(body) ?? `HTTP ${r.status}`);
    }
    return r.json() as Promise<unknown>;
  });
}

type SkillsRead = 'current' | 'fresh';
type MachineSkills = { skills: unknown[]; error: string | null };

let machineSkillsRead: { generation: number; settled: MachineSkills | null } | null = null;
let lastMachineSkills: MachineSkills | null = null;
let machineSkillsAwaited = false;
const machineSkillsListeners = new Set<() => void>();

function subscribeMachineSkillsAnswered(listener: () => void): () => void {
  machineSkillsListeners.add(listener);
  return () => machineSkillsListeners.delete(listener);
}

function notifyMachineSkillsAwaited(): void {
  if (!machineSkillsAwaited) return;
  machineSkillsAwaited = false;
  for (const listener of machineSkillsListeners) listener();
}

async function fetchMachineSkills(scope: BrainRequestScope): Promise<MachineSkills | null> {
  try {
    const payload = await requestSkillList(true, scope);
    const skills = (payload as { skills?: unknown }).skills;
    if (!Array.isArray(skills)) throw new Error('Machine skills response is incomplete.');
    return { skills, error: null };
  } catch (err) {
    if (isPublicApiScopeEnded(err)) return null;
    console.warn('[ok-skills] machine skills list failed:', err);
    return { skills: [], error: err instanceof Error ? err.message : String(err) };
  }
}

function readMachineSkills(scope: BrainRequestScope, generation: number, read: SkillsRead) {
  const current = machineSkillsRead;
  if (
    current !== null &&
    (current.settled === null || (current.generation === generation && read === 'current'))
  )
    return current;
  const next: NonNullable<typeof machineSkillsRead> = { generation, settled: null };
  machineSkillsRead = next;
  void fetchMachineSkills(scope).then((result) => {
    if (machineSkillsRead !== next) return;
    if (result === null) machineSkillsRead = null;
    else {
      next.settled = result;
      lastMachineSkills = result;
    }
    notifyMachineSkillsAwaited();
  });
  return next;
}

async function requestSkills(
  scope: BrainRequestScope,
  read: SkillsRead,
  generation: number,
): Promise<SkillSources> {
  if (machineSkillsHidden())
    return {
      payload: await requestSkillList(false, scope),
      machineError: null,
      revisioned: true,
      machinePending: false,
    };
  let machineRead = readMachineSkills(scope, generation, read);
  const brain = await requestSkillList(false, scope);
  if (machineRead.settled !== null && machineRead.generation !== generation)
    machineRead = readMachineSkills(scope, generation, 'current');
  const settled = machineRead.settled;
  const machinePending = settled === null;
  if (settled === null) machineSkillsAwaited = true;
  else if (settled.error !== null && machineSkillsRead === machineRead) machineSkillsRead = null;
  const machine = settled ?? lastMachineSkills;
  if (machine === null || machine.skills.length === 0)
    return {
      payload: brain,
      machineError: machine?.error ?? null,
      revisioned: false,
      machinePending,
    };
  const listed = brain as { skills?: unknown };
  return {
    payload: {
      ...(listed as object),
      skills: [...(Array.isArray(listed.skills) ? listed.skills : []), ...machine.skills],
    },
    machineError: machine.error,
    revisioned: false,
    machinePending,
  };
}

async function requestSkillsAtGeneration(
  scope: BrainRequestScope,
  read: SkillsRead,
): Promise<SkillSourcesResponse> {
  const generation = skillsGeneration;
  return { ...(await requestSkills(scope, read, generation)), generation };
}

const MAX_STALE_REFETCHES = 3;

interface SkillsReadWaiter {
  readonly after: number;
  readonly settle: () => void;
}

const skillsReadWaiters = new Set<SkillsReadWaiter>();

function keepsAsCurrent(response: SkillSourcesResponse): boolean {
  return response.revisioned && SkillsListResponseSchema.safeParse(response.payload).success;
}

registerBrainScopeReset(() => {
  lastSkills = null;
  inFlightSkills = null;
  lastKnownSkills = null;
  lastKnownSkillsGeneration = -1;
  lastKnownMachine = { error: null, pending: false };
  shownRevision = undefined;
  reconnectAwaitsReadAfter = null;
  pendingCopySplits.clear();
  machineSkillsRead = null;
  lastMachineSkills = null;
  machineSkillsAwaited = false;
  skillsReadWaiters.clear();
});

function fetchSkillsShared(read: SkillsRead = 'current'): Promise<SkillSourcesResponse> {
  ensureInvalidationSubscribed();
  if (inFlightSkills !== null) return inFlightSkills;
  if (read === 'current' && lastSkills?.generation === skillsGeneration)
    return Promise.resolve(lastSkills);
  const scope = takeBrainRequestScope();
  const pending: Promise<SkillSourcesResponse> = (async () => {
    for (let attempt = 0; attempt < MAX_STALE_REFETCHES; attempt++) {
      const data = await requestSkillsAtGeneration(scope, attempt === 0 ? read : 'current');
      if (data.generation === skillsGeneration) return data;
    }
    return requestSkillsAtGeneration(scope, 'current');
  })()
    .then((data) => {
      if (inFlightSkills === pending) lastSkills = keepsAsCurrent(data) ? data : null;
      for (const waiter of skillsReadWaiters) {
        if (data.generation < waiter.after) continue;
        skillsReadWaiters.delete(waiter);
        waiter.settle();
      }
      return data;
    })
    .finally(() => {
      if (inFlightSkills === pending) inFlightSkills = null;
    });
  inFlightSkills = pending;
  return pending;
}

export function readSkillsAfterNow(signal: AbortSignal): Promise<void> {
  invalidateSkills();
  const after = skillsGeneration;
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      skillsReadWaiters.delete(waiter);
      resolve();
    };
    const waiter: SkillsReadWaiter = {
      after,
      settle: () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
    };
    signal.addEventListener('abort', onAbort, { once: true });
    skillsReadWaiters.add(waiter);
    void fetchSkillsShared().catch(() => {});
  });
}

export function whenSkillsListContains(
  scope: SkillsListEntry['scope'],
  name: string,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<void> {
  return whenSkillsListShows(
    (skills) => skills.some((s) => s.scope === scope && s.name === name),
    timeoutMs,
    signal,
  );
}

export function whenSkillsListShows(
  matches: (skills: readonly SkillsListEntry[]) => boolean,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const hit = () => lastKnownSkills !== null && matches(lastKnownSkills);
  if (hit()) return Promise.resolve();
  void fetchSkillsShared().catch(() => {});
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const settle = () => {
      clearInterval(timer);
      unsub();
      signal?.removeEventListener('abort', settle);
      resolve();
    };
    const timer = setInterval(() => {
      if (hit() || Date.now() >= deadline) settle();
    }, 250);
    const unsub = subscribeToSkillsChanged(() => {
      if (signal?.aborted) return;
      void fetchSkillsShared().catch(() => {});
      if (hit()) settle();
    });
    signal?.addEventListener('abort', settle, { once: true });
  });
}

export function useSkills(options?: { enabled?: boolean }): AsyncState<
  readonly SkillsListEntry[]
> & {
  generation: number;
  machineError: string | null;
  machinePending: boolean;
  refresh: () => void;
} {
  const enabled = options?.enabled ?? true;
  const runtimeSource = useSyncExternalStore(
    subscribeRuntimeProfile,
    skillRuntimeSource,
    skillRuntimeSource,
  );
  const [state, setState] = useState<AsyncState<readonly SkillsListEntry[]>>(() =>
    lastKnownSkills !== null ? { status: 'ready', data: lastKnownSkills } : { status: 'idle' },
  );
  const [generation, setGeneration] = useState(() =>
    lastKnownSkills !== null ? lastKnownSkillsGeneration : -1,
  );
  const [refreshKey, setRefreshKey] = useState(0);
  const [machineError, setMachineError] = useState(() =>
    lastKnownSkills !== null ? lastKnownMachine.error : null,
  );
  const [machinePending, setMachinePending] = useState(
    () => lastKnownSkills !== null && lastKnownMachine.pending,
  );
  const appliedGeneration = useRef(-1);
  const freshRead = useRef(false);
  const readAgain = () => {
    freshRead.current = true;
    setRefreshKey((key) => key + 1);
  };
  useCloudOfflineRetry(state.status === 'error' ? state.message : null, readAgain);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const bump = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (appliedGeneration.current < skillsGeneration) setRefreshKey((k) => k + 1);
      }, 200);
    };
    const unsubLocal = subscribeToSkillsChanged(bump);
    const unsubRemote = subscribeToDocumentsChanged((channels) => {
      if (channels.includes('files')) bump();
    });
    const unsubContent = subscribeServerContentChanges((documentPaths) => {
      if (announcesSkillContent(documentPaths)) bump();
    });
    const unsubRevision = subscribeServerSkillsRevision(bump);
    const unsubMachine = subscribeMachineSkillsAnswered(() => setRefreshKey((key) => key + 1));
    return () => {
      unsubMachine();
      if (timer) clearTimeout(timer);
      unsubLocal();
      unsubRemote();
      unsubContent();
      unsubRevision();
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-fetch trigger is the only purpose of refreshKey
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    setState((prev) => (prev.status === 'ready' ? prev : { status: 'loading' }));
    const read: SkillsRead = freshRead.current ? 'fresh' : 'current';
    freshRead.current = false;
    fetchSkillsShared(read)
      .then((response) => {
        if (cancelled) return;
        setMachineError(response.machineError);
        setMachinePending(response.machinePending);
        const parsed = SkillsListResponseSchema.safeParse(response.payload);
        if (!parsed.success) {
          console.error(
            '[ok-skills] skills list response failed schema validation:',
            parsed.error.issues,
          );
          setState({ status: 'error', message: t`Server returned an incomplete skills response.` });
          return;
        }
        const stabilized = stabilizeCopySplits(parsed.data.skills);
        lastKnownSkills = stabilized.skills;
        lastKnownSkillsGeneration = response.generation;
        lastKnownMachine = { error: response.machineError, pending: response.machinePending };
        shownRevision = response.revisioned ? parsed.data.revision : undefined;
        appliedGeneration.current = response.generation;
        setState({ status: 'ready', data: stabilized.skills });
        setGeneration(response.generation);
        if (stabilized.retry) retryTimer = setTimeout(readAgain, COPY_SPLIT_RETRY_MS);
      })
      .catch((err: unknown) => {
        if (cancelled || isPublicApiScopeEnded(err)) return;
        setState((prev) =>
          prev.status === 'ready' && !isCloudNetworkError(err)
            ? prev
            : { status: 'error', message: cloudLoadErrorMessage(err, String(err)) },
        );
      });
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [refreshKey, enabled, runtimeSource]);

  const sourceState =
    state.status === 'ready'
      ? { status: 'ready' as const, data: applyOptimisticSkillMoves(state.data) }
      : state;
  return {
    ...sourceState,
    generation,
    machineError,
    machinePending,
    refresh: readAgain,
  };
}
