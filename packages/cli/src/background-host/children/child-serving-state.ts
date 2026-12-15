import type { ChildProcess } from 'node:child_process';
import { BRAIN_SERVER_FOLDER_GONE_EXIT_CODE } from '@inkeep/openknowledge-core';

export const CHILD_CRASH_LIMIT = 3;
export const CHILD_CRASH_WINDOW_MS = 5 * 60_000;
export const CHILD_CRASH_LOOP_REASON = 'stopped unexpectedly several times';

export interface SpawnedServer {
  readonly child: ChildProcess;
  readonly startedAt: string;
}

export type ChildHolder =
  | { readonly kind: 'spawned'; readonly server: SpawnedServer }
  | { readonly kind: 'adopted'; readonly pid: number; readonly startedAt: string };

export type ChildServing =
  | { readonly kind: 'stopped'; readonly reason: string | null }
  | { readonly kind: 'starting'; readonly server: SpawnedServer }
  | { readonly kind: 'running'; readonly holder: ChildHolder; readonly url: string }
  | { readonly kind: 'crashed'; readonly reason: string };

export interface ChildLifecycle {
  readonly serving: ChildServing;
  readonly crashes: readonly number[];
}

export type ChildEvent =
  | { readonly kind: 'spawned'; readonly server: SpawnedServer }
  | { readonly kind: 'ready'; readonly holder: ChildHolder; readonly url: string }
  | { readonly kind: 'released' }
  | { readonly kind: 'failed'; readonly how: string; readonly at: number }
  | { readonly kind: 'holder-stopping'; readonly reason: string }
  | { readonly kind: 'holder-gone' }
  | { readonly kind: 'pause-ended' };

export type ChildEventKind = ChildEvent['kind'];

const STOPPED: ChildServing = Object.freeze({ kind: 'stopped', reason: null });

export const CHILD_STOPPED: ChildLifecycle = Object.freeze({ serving: STOPPED, crashes: [] });

export function stepChild(state: ChildLifecycle, event: ChildEvent): ChildLifecycle {
  const { serving } = state;
  switch (event.kind) {
    case 'spawned':
      return { ...state, serving: { kind: 'starting', server: event.server } };
    case 'ready':
      return { ...state, serving: { kind: 'running', holder: event.holder, url: event.url } };
    case 'released':
      return serving === STOPPED ? state : { ...state, serving: STOPPED };
    case 'failed': {
      const crashes = [
        ...state.crashes.filter((when) => event.at - when < CHILD_CRASH_WINDOW_MS),
        event.at,
      ];
      return {
        crashes,
        serving:
          crashes.length >= CHILD_CRASH_LIMIT
            ? { kind: 'crashed', reason: CHILD_CRASH_LOOP_REASON }
            : { kind: 'stopped', reason: event.how },
      };
    }
    case 'holder-stopping':
      return serving.kind === 'stopped'
        ? { ...state, serving: { kind: 'stopped', reason: event.reason } }
        : state;
    case 'holder-gone':
      return serving.kind === 'running' && serving.holder.kind === 'adopted'
        ? { ...state, serving: STOPPED }
        : state;
    case 'pause-ended':
      return serving.kind === 'crashed' ? CHILD_STOPPED : state;
  }
}

export function crashPauseLeft(crashes: readonly number[], now: number): number {
  return Math.max(0, ...crashes) + CHILD_CRASH_WINDOW_MS - now;
}

export type ChildExitKind = 'stopping' | 'superseded' | 'clean' | 'folder-gone' | 'failed';

export function childExitKind(exit: {
  readonly stopping: boolean;
  readonly superseded: boolean;
  readonly beforeReady: boolean;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}): ChildExitKind {
  if (exit.stopping) return 'stopping';
  if (exit.superseded) return 'superseded';
  if (exit.code === BRAIN_SERVER_FOLDER_GONE_EXIT_CODE && exit.signal === null)
    return 'folder-gone';
  if (exit.code === 0 && exit.signal === null && !exit.beforeReady) return 'clean';
  return 'failed';
}

export function spawnedServer(serving: ChildServing): SpawnedServer | undefined {
  if (serving.kind === 'starting') return serving.server;
  if (serving.kind === 'running' && serving.holder.kind === 'spawned') return serving.holder.server;
  return undefined;
}

export function holderPid(serving: ChildServing): number | undefined {
  if (serving.kind === 'running' && serving.holder.kind === 'adopted') return serving.holder.pid;
  return spawnedServer(serving)?.child.pid;
}

export function childOwner(serving: ChildServing): ChildHolder['kind'] | null {
  return serving.kind === 'running' ? serving.holder.kind : null;
}

export function childUrl(serving: ChildServing): string | undefined {
  return serving.kind === 'running' ? serving.url : undefined;
}

export function childReason(serving: ChildServing): string | undefined {
  if (serving.kind === 'crashed') return serving.reason;
  return serving.kind === 'stopped' ? (serving.reason ?? undefined) : undefined;
}
