import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import type { AssetWriter } from './asset-write.ts';
import { recordWriteToLink, type WriteToLinkOutcome } from './asset-write-telemetry.ts';

export interface WriteToLinkTimerDeps {
  readonly budgetMs?: number;
  readonly record?: (startedAtMs: number, endedAtMs: number, outcome: WriteToLinkOutcome) => void;
}

export interface WriteToLinkTimer {
  track(writer: AssetWriter): AssetWriter;
  created(brainUrl: string, relPath: string): void;
  dispose(): void;
}

interface AwaitingCreated {
  readonly startedAtMs: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function createWriteToLinkTimer(deps: WriteToLinkTimerDeps = {}): WriteToLinkTimer {
  const budgetMs = deps.budgetMs ?? CLOUD_ASSET_LINK_WAIT_MS;
  const record = deps.record ?? recordWriteToLink;
  const awaiting = new Map<string, AwaitingCreated>();

  function close(key: string, outcome: WriteToLinkOutcome): void {
    const wait = awaiting.get(key);
    if (wait === undefined) return;
    clearTimeout(wait.timer);
    awaiting.delete(key);
    record(wait.startedAtMs, Date.now(), outcome);
  }

  function awaitCreated(key: string, startedAtMs: number): void {
    close(key, 'fallback-timeout');
    const timer = setTimeout(() => close(key, 'fallback-timeout'), budgetMs);
    timer.unref?.();
    awaiting.set(key, { startedAtMs, timer });
  }

  return {
    track(writer) {
      return {
        async write(brainUrl, request) {
          const startedAtMs = Date.now();
          const result = await writer.write(brainUrl, request);
          if (!result.ok) record(startedAtMs, Date.now(), 'refused');
          else if (result.deduped) record(startedAtMs, Date.now(), 'deduped');
          else if (brainUrl !== null) awaitCreated(linkKey(brainUrl, result.path), startedAtMs);
          return result;
        },
      };
    },
    created(brainUrl, relPath) {
      close(linkKey(brainUrl, relPath), 'created');
    },
    dispose() {
      for (const wait of awaiting.values()) clearTimeout(wait.timer);
      awaiting.clear();
    },
  };
}

function linkKey(brainUrl: string, relPath: string): string {
  return `${brainUrl}\0${relPath}`;
}
