import { resolve } from 'node:path';
import { sleep as defaultSleep } from '@inkeep/openknowledge-core';

export interface EnsureSingleFileDeps {
  readonly spawnSession: (absFile: string) => void;
  readonly isServing: (absFile: string) => Promise<boolean>;
  readonly realpath: (p: string) => Promise<string>;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_TIMEOUT_MS = 15000;

const inflight = new Map<string, Promise<boolean>>();

export function ensureSingleFileSession(
  absFile: string,
  deps: EnsureSingleFileDeps,
): Promise<boolean> {
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => Date.now());
  const pollMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const run = async (): Promise<boolean> => {
    const key = await deps.realpath(resolve(absFile)).catch(() => resolve(absFile));
    const existing = inflight.get(key);
    if (existing) return existing;

    const work = (async (): Promise<boolean> => {
      const serving = () => deps.isServing(key).catch(() => false);
      if (await serving()) return true;
      deps.spawnSession(key);
      const deadline = now() + timeoutMs;
      while (now() < deadline) {
        await sleep(pollMs);
        if (await serving()) return true;
      }
      return false;
    })().finally(() => {
      inflight.delete(key);
    });

    inflight.set(key, work);
    return work;
  };

  return run();
}

export function __resetEnsureSingleFileInflightForTests(): void {
  inflight.clear();
}
