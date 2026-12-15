import { randomUUID } from 'node:crypto';
import type {
  BrainServerOptions,
  StartBrainServerProgress,
  StartBrainServerRequest,
} from '@inkeep/openknowledge-core/server';
import type { BrainServerClient } from '../background/client/brain-server.ts';
import type { ShellWindowId } from '../window-states/window-states.ts';
import type { BackgroundRuns } from './background-runs.ts';
import {
  type StartOutcome,
  type StartTargetKind,
  startOutcome,
  waitsForBackground,
} from './start-outcomes.ts';

type WithoutFields<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type StartRequest = WithoutFields<StartBrainServerRequest, 'waiterId' | 'serverOptions'>;

type StartTarget = StartBrainServerRequest['target'];

export type WaitEnding = 'leave' | 'cancel';

export interface StartWait {
  readonly window: ShellWindowId | null;
  readonly waiterId: string;
  readonly controlWaiterId: string;
  readonly signal: AbortSignal;
}

export interface StartWaitsDeps {
  readonly brainServers: Pick<BrainServerClient, 'start' | 'leave' | 'cancel'>;
  readonly runs: BackgroundRuns;
  readonly serverOptions: () => BrainServerOptions;
  readonly afterOlderServer: (signal: AbortSignal) => Promise<void>;
}

export type WaitOwner = 'page' | 'main';

export interface StartWaits {
  begin(window: ShellWindowId | null, waiterId: string, owner?: WaitOwner): StartWait;
  run(
    wait: StartWait,
    request: StartRequest,
    target: StartTargetKind,
    onProgress?: (progress: StartBrainServerProgress) => void,
  ): Promise<StartOutcome>;
  finish(wait: StartWait): void;
  end(window: ShellWindowId, waiterId: string, ending: WaitEnding): void;
  endWindow(window: ShellWindowId): void;
  dispose(): void;
}

interface LiveWait extends StartWait {
  readonly ender: AbortController;
  readonly owner: WaitOwner;
}

export function createStartWaits(deps: StartWaitsDeps): StartWaits {
  const live = new Map<string, LiveWait>();
  const leftRunning = new Map<StartWait, StartTarget>();
  const canceledLeftRunning = new WeakSet<StartWait>();
  const rejoining = new Set<string>();
  const disposal = new AbortController();
  const keyOf = (window: ShellWindowId | null, waiterId: string) => `${window}\u0000${waiterId}`;

  const rejoinToCancel = async (target: StartTarget) => {
    const waiterId = randomUUID();
    rejoining.add(waiterId);
    try {
      for (;;) {
        if (disposal.signal.aborted) return;
        const runsBefore = deps.runs.runs();
        let joined = false;
        const result = await deps.brainServers.start(
          {
            mode: 'start-or-reuse',
            target,
            waiterId,
            serverOptions: deps.serverOptions(),
          },
          {
            onImportProgress: () => {
              if (joined) return;
              joined = true;
              void deps.brainServers.cancel(waiterId);
            },
          },
        );
        if (joined || !waitsForBackground(result)) return;
        await deps.runs.nextRun(runsBefore, disposal.signal);
      }
    } finally {
      rejoining.delete(waiterId);
    }
  };

  const cancelLeftRunning = (wait: StartWait, target: StartTarget) => {
    if (canceledLeftRunning.has(wait)) return;
    canceledLeftRunning.add(wait);
    void rejoinToCancel(target);
  };

  const end = (wait: LiveWait, ending: WaitEnding) => {
    if (wait.ender.signal.aborted) return;
    wait.ender.abort(ending);
    const target = leftRunning.get(wait);
    if (ending === 'cancel' && target !== undefined) {
      void deps.brainServers.leave(wait.controlWaiterId);
      cancelLeftRunning(wait, target);
      return;
    }
    if (ending === 'cancel') void deps.brainServers.cancel(wait.controlWaiterId);
    else void deps.brainServers.leave(wait.controlWaiterId);
  };

  return {
    begin(window, waiterId, owner = 'page') {
      const key = keyOf(window, waiterId);
      const earlier = live.get(key);
      if (earlier !== undefined) end(earlier, 'leave');
      const ender = new AbortController();
      const wait: LiveWait = {
        window,
        waiterId,
        signal: ender.signal,
        controlWaiterId: randomUUID(),
        ender,
        owner,
      };
      live.set(key, wait);
      return wait;
    },
    async run(wait, request, target, onProgress) {
      let sending: StartRequest = request;
      for (;;) {
        if (wait.signal.aborted) return { kind: 'stopped' };
        const runsBefore = deps.runs.runs();
        const result = await deps.brainServers.start(
          {
            ...sending,
            waiterId: wait.controlWaiterId,
            serverOptions: deps.serverOptions(),
          },
          {
            onImportProgress: (progress) => {
              leftRunning.delete(wait);
              if (!wait.signal.aborted) onProgress?.(progress);
            },
          },
        );
        const outcome = startOutcome(result, target);
        if (result.kind === 'failed' && result.failure.kind === 'background-disconnected') {
          sending = { mode: 'start-or-reuse', target: request.target };
          leftRunning.set(wait, request.target);
          if (wait.signal.reason === 'cancel') cancelLeftRunning(wait, request.target);
        } else if (outcome.kind !== 'wait-for-background') leftRunning.delete(wait);
        if (wait.signal.aborted) return outcome.kind === 'ready' ? outcome : { kind: 'stopped' };
        if (outcome.kind === 'wait-for-background') {
          await deps.runs.nextRun(runsBefore, wait.signal);
          continue;
        }
        if (outcome.kind === 'older-server-stopping') {
          await deps.afterOlderServer(wait.signal);
          continue;
        }
        return outcome;
      }
    },
    finish(wait) {
      leftRunning.delete(wait);
      const key = keyOf(wait.window, wait.waiterId);
      if (live.get(key) === wait) live.delete(key);
    },
    end(window, waiterId, ending) {
      const wait = live.get(keyOf(window, waiterId));
      if (wait !== undefined) end(wait, ending);
    },
    endWindow(window) {
      for (const wait of live.values())
        if (wait.window === window && wait.owner === 'page') end(wait, 'leave');
    },
    dispose() {
      disposal.abort();
      for (const wait of live.values()) end(wait, 'leave');
      for (const waiterId of rejoining) void deps.brainServers.leave(waiterId);
    },
  };
}
