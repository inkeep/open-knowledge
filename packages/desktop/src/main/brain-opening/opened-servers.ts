import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { BrainServerReady } from '@inkeep/openknowledge-core/server';
import { localServerOrigin } from './start-outcomes.ts';

export interface OpenedServer {
  readonly origin: string;
  readonly folder: string | null;
  readonly lockDir: string;
}

export interface OpenedServers {
  ready(brain: DeviceBrainId, ready: BrainServerReady): void;
  of(brain: DeviceBrainId): OpenedServer | undefined;
  onReady(listener: (brain: DeviceBrainId) => void): () => void;
}

export function createOpenedServers(): OpenedServers {
  const servers = new Map<DeviceBrainId, OpenedServer>();
  const listeners = new Set<(brain: DeviceBrainId) => void>();
  return {
    ready(brain, ready) {
      servers.set(brain, {
        origin: localServerOrigin(ready),
        folder: ready.folder,
        lockDir: ready.lockDir,
      });
      for (const listener of listeners) listener(brain);
    },
    of: (brain) => servers.get(brain),
    onReady(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
