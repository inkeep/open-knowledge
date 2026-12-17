import { setTimeout as sleep } from 'node:timers/promises';
import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import { classifyFolderState, type FolderSyncOutcome } from '@inkeep/openknowledge-core/server';
import { DETECTOR_POLICY } from '../bulk-policy.ts';
import type { LocalFolderBindingManager } from './folder-bindings.ts';

export type SettlingManager = Pick<
  LocalFolderBindingManager,
  'syncPassState' | 'onState' | 'rescan'
>;

export interface FolderPassResult {
  readonly outcome: FolderSyncOutcome;
  readonly state: CloudFolderState | null;
}

export interface FolderPassOptions {
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly now?: () => number;
  readonly quietMs?: number;
}

function settlingGeneration(state: CloudFolderState | null): number | null {
  return state?.safety?.settling?.generation ?? null;
}

export async function settleFolderPass(
  manager: SettlingManager,
  brainUrl: string,
  options: FolderPassOptions,
): Promise<FolderPassResult> {
  const now = options.now ?? Date.now;
  const quietMs = options.quietMs ?? DETECTOR_POLICY.quietMs;
  const { deadline, signal } = options;
  const over = () => now() >= deadline || signal.aborted;
  const nextState = () =>
    new Promise<void>((done) => {
      const finish = () => {
        clearTimeout(timer);
        stop();
        signal.removeEventListener('abort', finish);
        done();
      };
      const timer = setTimeout(finish, Math.max(0, deadline - now()));
      const stop = manager.onState((event) => {
        if (event.projectUrl === brainUrl) finish();
      });
      signal.addEventListener('abort', finish, { once: true });
    });

  for (;;) {
    const state = manager.syncPassState(brainUrl);
    if (state !== null && state.phase !== 'starting') break;
    if (over()) return { outcome: { kind: 'progressing' }, state };
    await nextState();
  }
  let quietChecked = false;
  for (;;) {
    const before = settlingGeneration(manager.syncPassState(brainUrl));
    const scanned = await manager.rescan(brainUrl);
    let state = manager.syncPassState(brainUrl);
    let outcome: FolderSyncOutcome =
      state === null ? { kind: 'progressing' } : classifyFolderState(state);
    let waited = false;
    while (outcome.kind === 'progressing' || (outcome.kind === 'blocked' && outcome.retryable)) {
      if (over()) return { outcome, state };
      await nextState();
      waited = true;
      state = manager.syncPassState(brainUrl);
      outcome = state === null ? { kind: 'progressing' } : classifyFolderState(state);
    }
    if (outcome.kind === 'blocked') return { outcome, state };
    if (!scanned) {
      if (over()) return { outcome: { kind: 'progressing' }, state };
      await nextState();
      continue;
    }
    if (waited || settlingGeneration(state) !== before) {
      quietChecked = false;
      if (over()) return { outcome: { kind: 'progressing' }, state };
      continue;
    }
    if (quietChecked) return { outcome, state };
    if (quietMs > 0 && now() + quietMs > deadline)
      return { outcome: { kind: 'progressing' }, state };
    await sleep(quietMs, undefined, { signal }).catch(() => undefined);
    if (signal.aborted) return { outcome: { kind: 'progressing' }, state };
    quietChecked = true;
  }
}
