import { setTimeout as sleep } from 'node:timers/promises';
import { isProcessAlive } from '../../process-alive.ts';
import type { GatewayOwnerFailure } from '../control/control.ts';
import type { BackgroundHostPaths } from '../paths.ts';
import { HOST_STOP_WAIT_MS, REGISTERED_KILL_WAIT_MS } from '../stop-budget.ts';
import { readRegisteredProcesses } from './process-registry.ts';

export const UNANSWERED_HOST_END_AFTER_MS = HOST_STOP_WAIT_MS;
export const UNANSWERED_HOST_TERM_GRACE_MS = 10_000;
export const UNANSWERED_HOST_MAX_GAP_MS = 20_000;

export const UNANSWERED_HOST_OUTCOMES = [
  'ended',
  'survived',
  'undelivered',
  'start-unreadable',
  'registry-unreadable',
  'unregistered',
  'replaced',
] as const;
export type UnansweredHostOutcome = (typeof UNANSWERED_HOST_OUTCOMES)[number];

export interface UnansweredHostEnd {
  readonly outcome: UnansweredHostOutcome;
  readonly cause?: string;
}

const SETTLED_REFUSALS: ReadonlySet<UnansweredHostOutcome> = new Set(['unregistered', 'replaced']);

export interface UnansweredHostDeps {
  readonly paths: Pick<BackgroundHostPaths, 'home' | 'runDir'>;
  readonly readStart: (pid: number) => number | null;
  readonly isAlive?: (pid: number) => boolean;
  readonly signal?: (pid: number, signal: NodeJS.Signals) => void;
  readonly now?: () => number;
  readonly endAfterMs?: number;
  readonly maxGapMs?: number;
  readonly termGraceMs?: number;
  readonly killWaitMs?: number;
  readonly pollMs?: number;
}

export interface UnansweredHostRecovery {
  observe(owner: {
    readonly pid: number;
    readonly category: GatewayOwnerFailure;
  }): Promise<UnansweredHostEnd | null>;
  clear(): void;
  refused(pid: number): boolean;
}

export function createUnansweredHostRecovery(deps: UnansweredHostDeps): UnansweredHostRecovery {
  const now = deps.now ?? Date.now;
  const endAfterMs = deps.endAfterMs ?? UNANSWERED_HOST_END_AFTER_MS;
  const maxGapMs = deps.maxGapMs ?? UNANSWERED_HOST_MAX_GAP_MS;
  let silent: { readonly pid: number; readonly since: number; readonly last: number } | null = null;
  let refusedPid: number | null = null;
  let ending: Promise<UnansweredHostEnd> | null = null;
  return {
    clear() {
      silent = null;
    },
    refused(pid) {
      return refusedPid === pid;
    },
    observe(owner) {
      if (ending !== null) return ending;
      if (owner.category !== 'control-unanswered') {
        silent = null;
        return Promise.resolve(null);
      }
      if (refusedPid === owner.pid) return Promise.resolve(null);
      const at = now();
      silent =
        silent === null || silent.pid !== owner.pid || at - silent.last > maxGapMs
          ? { pid: owner.pid, since: at, last: at }
          : { ...silent, last: at };
      if (at - silent.since < endAfterMs) return Promise.resolve(null);
      ending = endUnansweredHost(deps, owner.pid)
        .then((end) => {
          if (SETTLED_REFUSALS.has(end.outcome)) refusedPid = owner.pid;
          return end;
        })
        .finally(() => {
          ending = null;
          silent = null;
        });
      return ending;
    },
  };
}

export async function endUnansweredHost(
  deps: UnansweredHostDeps,
  pid: number,
): Promise<UnansweredHostEnd> {
  const isAlive = deps.isAlive ?? isProcessAlive;
  const signal =
    deps.signal ?? ((target: number, sig: NodeJS.Signals) => process.kill(target, sig));
  const pollMs = deps.pollMs ?? 100;
  const skipped: string[] = [];
  const entry = readRegisteredProcesses(deps.paths, (message) => skipped.push(message)).find(
    (registered) => registered.pid === pid && registered.kind === 'gateway-host',
  );
  if (entry === undefined)
    return skipped.length > 0
      ? { outcome: 'registry-unreadable', cause: skipped.join('; ') }
      : { outcome: 'unregistered', cause: 'no gateway host is registered under its pid' };
  const recorded = entry.osStartedAt;
  if (recorded === null)
    return { outcome: 'unregistered', cause: 'it was registered without a start time' };
  const exited = async (waitMs: number): Promise<boolean> => {
    const deadline = performance.now() + waitMs;
    while (isAlive(pid)) {
      if (performance.now() >= deadline) return false;
      await sleep(pollMs);
    }
    return true;
  };
  const steps: readonly (readonly [NodeJS.Signals, number])[] = [
    ['SIGTERM', deps.termGraceMs ?? UNANSWERED_HOST_TERM_GRACE_MS],
    ['SIGKILL', deps.killWaitMs ?? REGISTERED_KILL_WAIT_MS],
  ];
  let signalled = false;
  for (const [sig, waitMs] of steps) {
    if (!isAlive(pid)) return { outcome: 'ended' };
    const start = deps.readStart(pid);
    if (start === null)
      return isAlive(pid) ? { outcome: 'start-unreadable' } : { outcome: 'ended' };
    if (start !== recorded)
      return signalled
        ? { outcome: 'ended' }
        : { outcome: 'replaced', cause: 'its OS start time no longer matches the registry' };
    try {
      signal(pid, sig);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? String(error);
      if (code === 'ESRCH') return { outcome: 'ended' };
      return { outcome: 'undelivered', cause: `${sig} could not be delivered (${code})` };
    }
    signalled = true;
    if (await exited(waitMs)) return { outcome: 'ended' };
  }
  return { outcome: 'survived' };
}
